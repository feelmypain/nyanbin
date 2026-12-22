//! The connection to a client, and how long the server lets it stand still.

use std::{
    error::Error,
    fmt, io,
    pin::Pin,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    time::{Sleep, sleep},
};

/// How long a client may stop reading its answer. If that is a note that was
/// revealed for the last time, it exists nowhere else.
const LONGEST_STALL: Duration = Duration::from_secs(60);

/// The client did not move anything for too long.
#[derive(Debug)]
pub struct Stalled;

impl fmt::Display for Stalled {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("the client stalled")
    }
}

impl Error for Stalled {}

/// Times how long something stands still.
pub struct Patience {
    limit: Duration,
    /// Runs while it does.
    ends: Option<Pin<Box<Sleep>>>,
}

impl Patience {
    pub fn new(limit: Duration) -> Self {
        Self { limit, ends: None }
    }

    /// Passes progress on, and turns a wait that took too long into an error.
    pub fn watch<T>(
        &mut self,
        context: &mut Context<'_>,
        progress: Poll<T>,
    ) -> Poll<Result<T, Stalled>> {
        if let Poll::Ready(progress) = progress {
            self.ends = None;
            return Poll::Ready(Ok(progress));
        }
        let ends = self.ends.get_or_insert_with(|| Box::pin(sleep(self.limit)));
        ends.as_mut().poll(context).map(|()| Err(Stalled))
    }
}

/// A connection that breaks once its client has stopped reading. Otherwise
/// the answer would stay in memory for as long as the client likes.
pub struct ClientStream<S> {
    stream: S,
    patience: Patience,
}

impl<S> ClientStream<S> {
    pub fn new(stream: S) -> Self {
        Self {
            stream,
            patience: Patience::new(LONGEST_STALL),
        }
    }

    fn watch_write(
        &mut self,
        context: &mut Context<'_>,
        written: Poll<io::Result<usize>>,
    ) -> Poll<io::Result<usize>> {
        let written = self.patience.watch(context, written);
        written.map(|written| written.unwrap_or_else(|_| Err(io::ErrorKind::TimedOut.into())))
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for ClientStream<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(context, buffer)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for ClientStream<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        let written = Pin::new(&mut self.stream).poll_write(context, bytes);
        self.watch_write(context, written)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        slices: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let written = Pin::new(&mut self.stream).poll_write_vectored(context, slices);
        self.watch_write(context, written)
    }

    fn is_write_vectored(&self) -> bool {
        self.stream.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(context)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(context)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt, duplex},
        time::Instant,
    };

    #[tokio::test(start_paused = true)]
    async fn a_client_that_stops_reading_is_cut_off() {
        let (server, _client) = duplex(1024);
        let mut stream = ClientStream::new(server);
        let start = Instant::now();
        let error = stream.write_all(&[0; 4096]).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert_eq!(start.elapsed().as_secs(), LONGEST_STALL.as_secs());
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_client_is_served_as_long_as_it_reads() {
        let (server, mut client) = duplex(1024);
        let mut stream = ClientStream::new(server);
        let reader = tokio::spawn(async move {
            let mut piece = [0; 1024];
            for _ in 0..4 {
                sleep(LONGEST_STALL - Duration::from_secs(1)).await;
                client.read_exact(&mut piece).await.unwrap();
            }
        });
        stream.write_all(&[0; 4096]).await.unwrap();
        reader.await.unwrap();
    }
}
