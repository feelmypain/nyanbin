//! The web app's files. They never change while the server runs, so they are
//! all read once at startup and every request is answered from memory.

use axum::{
    body::Bytes,
    http::{
        HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri,
        header::{
            ACCEPT_ENCODING, ALLOW, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_TYPE, ETAG,
            IF_NONE_MATCH, LOCATION, VARY,
        },
    },
    response::{IntoResponse, Response},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use percent_encoding::percent_decode_str;
use ring::digest::{SHA256, digest};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
};

/// The page that starts the app. Every route the app draws itself, such as
/// `/note/{id}`, is answered with it.
const SHELL: &str = "/index.html";

/// Every file by its path, such as `/my logo.png`. A request is only ever
/// looked up here, so no path can lead outside the directory.
#[derive(Debug, Default)]
pub struct Frontend {
    files: HashMap<String, File>,
}

#[derive(Debug)]
struct File {
    plain: Bytes,
    brotli: Option<Bytes>,
    gzip: Option<Bytes>,
    content_type: &'static str,
    cache_control: &'static str,
    etag: HeaderValue,
}

/// What an address leads to.
enum Found<'a> {
    File(&'a File),
    /// The page of a folder, but without the slash at the end that its
    /// relative links need.
    Folder,
}

impl Frontend {
    /// Reads every file under `root`, and says what it had to leave out. A
    /// directory that does not exist holds no files: the server then answers
    /// the API alone.
    pub fn load(root: &Path) -> (Self, Vec<String>) {
        let mut tree = Tree::default();
        if root.exists() {
            let read = tree.read(root, "", &[]);
            tree.note_failure(root, read);
        }
        (Self::from_contents(tree.contents), tree.left_out)
    }

    /// The build writes `.br` and `.gz` copies next to each file worth
    /// compressing. They become encodings of that file, so nothing is
    /// compressed per request.
    fn from_contents(contents: HashMap<String, Bytes>) -> Self {
        let is_copy = |path: &str| {
            path.strip_suffix(".br")
                .or_else(|| path.strip_suffix(".gz"))
                .is_some_and(|original| contents.contains_key(original))
        };
        let files = contents
            .iter()
            .filter(|(path, _)| !is_copy(path))
            .map(|(path, plain)| {
                let hash = URL_SAFE_NO_PAD.encode(&digest(&SHA256, plain).as_ref()[..12]);
                let file = File {
                    plain: plain.clone(),
                    brotli: contents.get(&format!("{path}.br")).cloned(),
                    gzip: contents.get(&format!("{path}.gz")).cloned(),
                    content_type: content_type(path),
                    cache_control: cache_control(path),
                    // Weak, because one tag stands for all encodings.
                    etag: HeaderValue::from_str(&format!("W/\"{hash}\""))
                        .expect("base64url is valid in a header"),
                };
                (path.clone(), file)
            })
            .collect();
        Self { files }
    }

    pub fn has_shell(&self) -> bool {
        self.files.contains_key(SHELL)
    }

    pub fn respond(&self, method: &Method, address: &Uri, headers: &HeaderMap) -> Response {
        if method != Method::GET && method != Method::HEAD {
            return (StatusCode::METHOD_NOT_ALLOWED, [(ALLOW, "GET, HEAD")]).into_response();
        }
        match self.find(address.path()) {
            Some(Found::File(file)) => file.respond(headers),
            Some(Found::Folder) => {
                // Relative, so that it cannot lead to another host.
                let name = address.path().rsplit('/').next().unwrap_or_default();
                let query = address.query().map(|query| format!("?{query}"));
                let location = format!("./{name}/{}", query.unwrap_or_default());
                (StatusCode::TEMPORARY_REDIRECT, [(LOCATION, location)]).into_response()
            }
            None => StatusCode::NOT_FOUND.into_response(),
        }
    }

    /// The file itself, then the page of a folder that the operator has added
    /// (`/legal/` is stored as `/legal/index.html`), then the prerendered page
    /// (`/docs/api` is stored as `/docs/api.html`), then the shell, so that
    /// the app's own routes open instead of giving a 404.
    fn find(&self, sent: &str) -> Option<Found<'_>> {
        // One file has many addresses: `/logo.png`, `/%6Cogo.png`, `//logo.png`.
        let decoded = percent_decode_str(sent).decode_utf8_lossy();
        let segments = decoded.split('/').filter(|segment| !segment.is_empty());
        let path: String = segments.flat_map(|segment| ["/", segment]).collect();
        let file = |path: &str| self.files.get(path).map(Found::File);
        let exact = file(&path);
        // A missing build file is a real 404: the shell would hand HTML to a
        // script, style, or font request.
        if exact.is_some() || path.starts_with("/_app/") {
            return exact;
        }
        match file(&format!("{path}/index.html")) {
            Some(_) if !sent.ends_with('/') => Some(Found::Folder),
            page => page
                .or_else(|| file(&format!("{path}.html")))
                .or_else(|| file(SHELL)),
        }
    }
}

impl File {
    fn respond(&self, request: &HeaderMap) -> Response {
        let caching = [
            (CACHE_CONTROL, HeaderValue::from_static(self.cache_control)),
            (ETAG, self.etag.clone()),
            (VARY, HeaderValue::from_static("accept-encoding")),
        ];
        // A proxy that compresses a file itself may have dropped the `W/`.
        let same = |tag: &str| tag == "*" || self.etag == tag || self.etag == format!("W/{tag}");
        if list(request, IF_NONE_MATCH).any(same) {
            return (StatusCode::NOT_MODIFIED, caching).into_response();
        }
        let (encoding, body) = match (&self.brotli, &self.gzip) {
            (Some(brotli), _) if accepts(request, "br") => (Some("br"), brotli),
            (_, Some(gzip)) if accepts(request, "gzip") => (Some("gzip"), gzip),
            _ => (None, &self.plain),
        };
        let content_type = [(CONTENT_TYPE, self.content_type)];
        let encoding = encoding.map(|name| [(CONTENT_ENCODING, name)]);
        (caching, content_type, encoding, body.clone()).into_response()
    }
}

/// The files of a directory. One that cannot be read, such as a mounted logo
/// that belongs to another user, is no reason to go without the others.
#[derive(Default)]
struct Tree {
    contents: HashMap<String, Bytes>,
    left_out: Vec<String>,
}

impl Tree {
    /// `parents` are the directories around this one.
    fn read(&mut self, directory: &Path, url: &str, parents: &[PathBuf]) -> io::Result<()> {
        let real = directory.canonicalize()?;
        if parents.contains(&real) {
            return Err(io::Error::other("it leads back to a folder around it"));
        }
        let parents = [parents, &[real]].concat();
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            let path = entry.path();
            let url = format!("{url}/{}", entry.file_name().to_string_lossy());
            // Follows links, which mounted directories are often made of.
            let read = fs::metadata(&path).and_then(|found| {
                if found.is_dir() {
                    return self.read(&path, &url, &parents);
                }
                if !found.is_file() {
                    return Err(io::Error::other("it is neither a file nor a folder"));
                }
                self.contents.insert(url, fs::read(&path)?.into());
                Ok(())
            });
            self.note_failure(&path, read);
        }
        Ok(())
    }

    fn note_failure(&mut self, path: &Path, read: io::Result<()>) {
        if let Err(error) = read {
            self.left_out.push(format!("{}: {error}", path.display()));
        }
    }
}

/// The members of a comma-separated header, which may be sent in parts.
fn list(headers: &HeaderMap, name: HeaderName) -> impl Iterator<Item = &str> {
    headers
        .get_all(name)
        .into_iter()
        .filter_map(|line| line.to_str().ok())
        .flat_map(|line| line.split(','))
        .map(str::trim)
}

/// True when the client takes this encoding. A weight of zero refuses it.
fn accepts(request: &HeaderMap, encoding: &str) -> bool {
    list(request, ACCEPT_ENCODING).any(|member| {
        let (name, weight) = member.split_once(';').unwrap_or((member, ""));
        let weight = weight.split_once('=').map_or("1", |(_, weight)| weight);
        name.trim().eq_ignore_ascii_case(encoding) && weight.trim().parse() != Ok(0.0)
    })
}

/// Build files carry a hash of their content in their name and never change.
/// Everything else must be revalidated, so that a new version can never pair
/// a cached page with scripts that no longer exist.
fn cache_control(path: &str) -> &'static str {
    if path.starts_with("/_app/immutable/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

/// `nosniff` is set on every response, so a wrong type breaks the file.
fn content_type(path: &str) -> &'static str {
    let extension = path.rsplit_once('.').map_or("", |(_, extension)| extension);
    match extension.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "xml" => "application/xml",
        "pdf" => "application/pdf",
        "wasm" => "application/wasm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frontend(files: &[(&str, &'static str)]) -> Frontend {
        let contents = files
            .iter()
            .map(|(path, content)| ((*path).to_owned(), Bytes::from_static(content.as_bytes())));
        Frontend::from_contents(contents.collect())
    }

    fn get(frontend: &Frontend, path: &str, headers: &[(HeaderName, &'static str)]) -> Response {
        let headers = headers
            .iter()
            .map(|(name, value)| (name.clone(), HeaderValue::from_static(value)))
            .collect();
        frontend.respond(&Method::GET, &path.parse().unwrap(), &headers)
    }

    fn found<'a>(frontend: &'a Frontend, path: &str) -> &'a [u8] {
        match frontend.find(path) {
            Some(Found::File(file)) => &file.plain,
            Some(Found::Folder) => b"a slash is missing",
            None => b"nothing",
        }
    }

    fn header(response: &Response, name: HeaderName) -> &str {
        response
            .headers()
            .get(name)
            .map_or("", |value| value.to_str().unwrap())
    }

    #[test]
    fn a_path_leads_to_its_file_then_its_page_then_the_shell() {
        let app = frontend(&[
            ("/index.html", "shell"),
            ("/docs/api.html", "docs"),
            ("/legal/index.html", "legal"),
            ("/legal/terms.css", "style"),
            ("/legal.html", "a file beside the folder"),
            ("/robots.txt", "robots"),
            ("/größe a+b.png", "logo"),
            ("/_app/immutable/a.js", "script"),
        ]);
        for (path, expected) in [
            ("/", "shell"),
            ("/index.html", "shell"),
            ("/note/abc", "shell"),
            // A link pasted with the full stop that ended its sentence.
            ("/note/abc.", "shell"),
            ("/docs", "shell"),
            ("/../../etc/passwd", "shell"),
            ("/docs/api", "docs"),
            ("/docs/api/", "docs"),
            ("/legal/", "legal"),
            ("/legal", "a slash is missing"),
            ("/legal%2F", "a slash is missing"),
            ("/legal%2F/", "legal"),
            ("/legal/index.html", "legal"),
            ("/legal.html", "a file beside the folder"),
            ("/legal/terms.css", "style"),
            ("/legal/other", "shell"),
            ("/robots.txt", "robots"),
            ("/r%6fbots.txt", "robots"),
            ("//robots.txt", "robots"),
            ("/gr%c3%b6%C3%9fe%20a+b.png", "logo"),
            ("/%ff", "shell"),
            ("/_app/immutable/a.js", "script"),
            ("/_app/immutable/old.js", "nothing"),
            ("/%5Fapp/immutable/old.js", "nothing"),
        ] {
            assert_eq!(found(&app, path), expected.as_bytes(), "{path}");
        }
        assert_eq!(found(&frontend(&[]), "/"), b"nothing");
        assert!(app.has_shell() && !frontend(&[]).has_shell());
    }

    #[test]
    fn a_folder_without_its_slash_is_sent_to_the_one_with_it() {
        let app = frontend(&[("/legal/eu/index.html", "legal")]);
        for (path, location) in [
            ("/legal/eu", "./eu/"),
            ("/legal/%65u", "./%65u/"),
            ("//legal//eu", "./eu/"),
            (
                "/legal/eu?lang=de&to=//a.example/",
                "./eu/?lang=de&to=//a.example/",
            ),
        ] {
            let response = get(&app, path, &[]);
            assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT, "{path}");
            assert_eq!(header(&response, LOCATION), location, "{path}");
        }
    }

    #[test]
    fn only_build_files_are_cached_without_revalidation() {
        let app = frontend(&[("/index.html", "shell"), ("/_app/immutable/a.js", "script")]);
        let script = get(&app, "/_app/immutable/a.js", &[]);
        assert_eq!(
            header(&script, CACHE_CONTROL),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(
            header(&script, CONTENT_TYPE),
            "text/javascript; charset=utf-8"
        );
        let page = get(&app, "/note/abc", &[]);
        assert_eq!(header(&page, CACHE_CONTROL), "no-cache");
        assert_eq!(header(&page, CONTENT_TYPE), "text/html; charset=utf-8");
    }

    #[test]
    fn compressed_copies_go_to_clients_that_take_them() {
        let app = frontend(&[
            ("/index.html", "shell"),
            ("/index.html.br", "brotli"),
            ("/index.html.gz", "gzip"),
            ("/backup.tar.gz", "a file of its own"),
        ]);
        for (accepted, encoding) in [
            ("gzip, deflate, br, zstd", "br"),
            ("BR", "br"),
            ("gzip;q=1.0, br;q=0.5", "br"),
            ("br;q=0, gzip", "gzip"),
            ("br; q=0.000, gzip", "gzip"),
            ("br;Q=0, gzip", "gzip"),
            ("zstd", ""),
            ("", ""),
        ] {
            let response = get(&app, "/", &[(ACCEPT_ENCODING, accepted)]);
            assert_eq!(header(&response, CONTENT_ENCODING), encoding, "{accepted}");
            // Without this a shared cache could hand one client's encoding
            // to another client that cannot read it.
            assert_eq!(header(&response, VARY), "accept-encoding");
        }
        assert!(!app.files.contains_key("/index.html.br"));
        assert!(app.files.contains_key("/backup.tar.gz"));
    }

    #[test]
    fn an_unchanged_file_is_not_sent_again() {
        let app = frontend(&[("/index.html", "shell"), ("/index.html.br", "brotli")]);
        let first = get(&app, "/", &[]);
        assert_eq!(first.status(), StatusCode::OK);
        let etag = first.headers().get(ETAG).unwrap().clone();
        let strong = etag.to_str().unwrap().trim_start_matches("W/");
        for tags in ["\"other\", W/{}", "W/{}", "{}", "*"] {
            let tags = tags.replace("{}", strong);
            let headers = HeaderMap::from_iter([(IF_NONE_MATCH, tags.parse().unwrap())]);
            let again = app.respond(&Method::GET, &Uri::from_static("/note/abc"), &headers);
            assert_eq!(again.status(), StatusCode::NOT_MODIFIED, "{tags}");
            assert_eq!(again.headers().get(ETAG), Some(&etag));
            assert_eq!(header(&again, CACHE_CONTROL), "no-cache");
        }
        let changed = frontend(&[("/index.html", "new shell")]);
        let headers = HeaderMap::from_iter([(IF_NONE_MATCH, etag.clone())]);
        let response = changed.respond(&Method::GET, &Uri::from_static("/"), &headers);
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[test]
    fn other_methods_are_refused_with_the_ones_allowed() {
        let app = frontend(&[("/index.html", "shell")]);
        let response = app.respond(&Method::POST, &Uri::from_static("/"), &HeaderMap::new());
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(header(&response, ALLOW), "GET, HEAD");
    }

    /// A directory with a web app in it, which `spoil` can add to.
    fn load(name: &str, spoil: impl FnOnce(&Path)) -> (Vec<String>, Vec<String>) {
        let root = std::env::temp_dir().join(format!("nyanbin-{name}-{}", std::process::id()));
        fs::create_dir_all(root.join("_app/immutable")).unwrap();
        fs::write(root.join("index.html"), "shell").unwrap();
        fs::write(root.join("my logo.png"), "logo").unwrap();
        fs::write(root.join("_app/immutable/a.js"), "script").unwrap();
        spoil(&root);
        let (app, left_out) = Frontend::load(&root);
        fs::remove_dir_all(&root).unwrap();
        assert!(app.has_shell() && !Frontend::load(&root).0.has_shell());
        let mut paths: Vec<_> = app.files.into_keys().collect();
        paths.sort();
        (paths, left_out)
    }

    const PATHS: [&str; 3] = ["/_app/immutable/a.js", "/index.html", "/my logo.png"];

    #[test]
    fn a_directory_is_read_with_all_that_is_in_it() {
        let (paths, left_out) = load("frontend", |_| ());
        assert_eq!(paths, PATHS);
        assert!(left_out.is_empty(), "{left_out:?}");
    }

    #[cfg(unix)]
    #[test]
    fn what_cannot_be_read_is_left_out_and_named() {
        use std::os::unix::fs::symlink;
        let (paths, left_out) = load("unreadable", |root| {
            symlink("nowhere", root.join("logo.png")).unwrap();
            symlink("..", root.join("_app/up")).unwrap();
        });
        assert_eq!(paths, PATHS);
        assert_eq!(left_out.len(), 2, "{left_out:?}");
        assert!(left_out.iter().any(|path| path.contains("logo.png: ")));
        assert!(
            left_out
                .iter()
                .any(|path| path.contains("up: it leads back"))
        );
    }
}
