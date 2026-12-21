//! The web app's files. They never change while the server runs, so they are
//! all read once at startup and every request is answered from memory.

use axum::{
    body::Bytes,
    http::{
        HeaderMap, HeaderName, HeaderValue, Method, StatusCode,
        header::{
            ACCEPT_ENCODING, ALLOW, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_TYPE, ETAG,
            IF_NONE_MATCH, VARY,
        },
    },
    response::{IntoResponse, Response},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::digest::{SHA256, digest};
use std::{collections::HashMap, fs, io, path::Path};
use url::Url;

/// The page that starts the app. Every route the app draws itself, such as
/// `/note/{id}`, is answered with it.
const SHELL: &str = "/index.html";

/// Every file by the path a browser requests it with. A request is only ever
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

impl Frontend {
    /// Reads every file under `root`. A directory that does not exist holds
    /// no files: the server then answers the API alone.
    pub fn load(root: &Path) -> io::Result<Self> {
        let mut contents = HashMap::new();
        if root.exists() {
            let base = Url::parse("http://localhost/").map_err(io::Error::other)?;
            read_tree(root, &base, &mut contents)?;
        }
        Ok(Self::from_contents(contents))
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

    pub fn respond(&self, method: &Method, path: &str, headers: &HeaderMap) -> Response {
        if method != Method::GET && method != Method::HEAD {
            return (StatusCode::METHOD_NOT_ALLOWED, [(ALLOW, "GET, HEAD")]).into_response();
        }
        match self.find(path) {
            Some(file) => file.respond(headers),
            None => StatusCode::NOT_FOUND.into_response(),
        }
    }

    /// The file itself, then the prerendered page (`/docs/api` is stored as
    /// `/docs/api.html`), then the shell, so that the app's own routes open
    /// instead of giving a 404.
    fn find(&self, path: &str) -> Option<&File> {
        let path = path.trim_end_matches('/');
        let exact = self.files.get(path);
        // A missing build file is a real 404: the shell would hand HTML to a
        // script, style, or font request.
        if exact.is_some() || path.starts_with("/_app/") {
            return exact;
        }
        self.files
            .get(&format!("{path}.html"))
            .or_else(|| self.files.get(SHELL))
    }
}

impl File {
    fn respond(&self, request: &HeaderMap) -> Response {
        let caching = [
            (CACHE_CONTROL, HeaderValue::from_static(self.cache_control)),
            (ETAG, self.etag.clone()),
            (VARY, HeaderValue::from_static("accept-encoding")),
        ];
        if list(request, IF_NONE_MATCH).any(|tag| tag == "*" || self.etag == tag) {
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

fn read_tree(directory: &Path, url: &Url, contents: &mut HashMap<String, Bytes>) -> io::Result<()> {
    for entry in fs::read_dir(directory)? {
        let path = entry?.path();
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let mut url = url.clone();
        // `my logo.png` is requested as `/my%20logo.png`.
        if let Ok(mut segments) = url.path_segments_mut() {
            segments.pop_if_empty().push(&name);
        }
        // Follows links, which mounted directories are often made of.
        if path.is_dir() {
            read_tree(&path, &url, contents)?;
        } else {
            contents.insert(url.path().to_owned(), fs::read(&path)?.into());
        }
    }
    Ok(())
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
        let (name, weight) = member.split_once(';').unwrap_or((member, "q=1"));
        let weight = weight.trim().strip_prefix("q=").unwrap_or("1");
        name.trim().eq_ignore_ascii_case(encoding) && weight.parse() != Ok(0.0)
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
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "xml" => "application/xml",
        "pdf" => "application/pdf",
        "wasm" => "application/wasm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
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
        frontend.respond(&Method::GET, path, &headers)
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
            ("/robots.txt", "robots"),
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
            ("/robots.txt", "robots"),
            ("/_app/immutable/a.js", "script"),
        ] {
            assert_eq!(app.find(path).unwrap().plain, expected, "{path}");
        }
        assert!(app.find("/_app/immutable/old.js").is_none());
        assert!(frontend(&[]).find("/").is_none());
        assert!(app.has_shell() && !frontend(&[]).has_shell());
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
        for tags in ["\"other\", {}", "{}", "*"] {
            let tags = tags.replace("{}", etag.to_str().unwrap());
            let headers = HeaderMap::from_iter([(IF_NONE_MATCH, tags.parse().unwrap())]);
            let again = app.respond(&Method::GET, "/note/abc", &headers);
            assert_eq!(again.status(), StatusCode::NOT_MODIFIED, "{tags}");
            assert_eq!(again.headers().get(ETAG), Some(&etag));
            assert_eq!(header(&again, CACHE_CONTROL), "no-cache");
        }
        let changed = frontend(&[("/index.html", "new shell")]);
        let headers = HeaderMap::from_iter([(IF_NONE_MATCH, etag)]);
        let response = changed.respond(&Method::GET, "/", &headers);
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[test]
    fn other_methods_are_refused_with_the_ones_allowed() {
        let app = frontend(&[("/index.html", "shell")]);
        let response = app.respond(&Method::POST, "/", &HeaderMap::new());
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(header(&response, ALLOW), "GET, HEAD");
    }

    #[test]
    fn a_directory_is_read_with_the_paths_browsers_request() {
        let root = std::env::temp_dir().join(format!("nyanbin-frontend-{}", std::process::id()));
        fs::create_dir_all(root.join("_app/immutable")).unwrap();
        fs::write(root.join("index.html"), "shell").unwrap();
        fs::write(root.join("my logo.png"), "logo").unwrap();
        fs::write(root.join("_app/immutable/a.js"), "script").unwrap();
        let app = Frontend::load(&root);
        fs::remove_dir_all(&root).unwrap();
        let mut paths: Vec<_> = app.unwrap().files.into_keys().collect();
        paths.sort();
        assert_eq!(
            paths,
            ["/_app/immutable/a.js", "/index.html", "/my%20logo.png"]
        );
        assert!(!Frontend::load(&root).unwrap().has_shell());
    }
}
