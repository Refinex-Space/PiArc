//! The HTTP response body: a fixed list of chunks, optionally ending in an abort or a stall.

use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use hyper::body::{Body, Bytes, Frame, SizeHint};
use tokio::time::{Instant, Sleep};

/// The error that aborts a response, making hyper close the connection mid-body.
#[derive(Debug, thiserror::Error)]
#[error("scripted disconnect")]
pub(crate) struct ScriptedDisconnect;

/// How the body ends after its last chunk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ending {
    Complete,
    Abort,
    Stall,
}

/// Response body built from pre-encoded chunks.
///
/// With `Abort`, the body returns `Pending` once after its last chunk (waking itself at
/// once) so hyper flushes the chunks to the socket, and then fails; hyper reacts to the
/// failure by closing the connection without finishing the chunked encoding, which is what
/// a client sees when a stream breaks. With `Stall`, it returns `Pending` without ever
/// waking: hyper flushes the chunks and the response stays open until the client closes the
/// connection, which drops the body.
pub(crate) struct ScriptBody {
    chunks: VecDeque<Bytes>,
    ending: Ending,
    flushed: bool,
    /// The interval between chunks (a model streaming at a known rate): chunk `n` goes out
    /// `n` intervals after the first, so the time a slow reader or machine spends between
    /// chunks does not add up and lower the rate.
    pace: Option<Duration>,
    sent: usize,
    /// When the first chunk went out.
    started: Option<Instant>,
    sleep: Option<Pin<Box<Sleep>>>,
}

impl ScriptBody {
    pub(crate) fn complete(chunks: impl IntoIterator<Item = String>) -> Self {
        Self {
            chunks: chunks.into_iter().map(Bytes::from).collect(),
            ending: Ending::Complete,
            flushed: false,
            pace: None,
            sent: 0,
            started: None,
            sleep: None,
        }
    }

    /// The same body, sending a chunk every `pace` after the first.
    pub(crate) fn paced(self, pace: Option<Duration>) -> Self {
        Self { pace, ..self }
    }

    pub(crate) fn aborted(chunks: impl IntoIterator<Item = String>) -> Self {
        Self {
            ending: Ending::Abort,
            ..Self::complete(chunks)
        }
    }

    pub(crate) fn stalled(chunks: impl IntoIterator<Item = String>) -> Self {
        Self {
            ending: Ending::Stall,
            ..Self::complete(chunks)
        }
    }
}

impl Body for ScriptBody {
    type Data = Bytes;
    type Error = ScriptedDisconnect;

    fn poll_frame(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, ScriptedDisconnect>>> {
        let this = self.get_mut();
        if !this.chunks.is_empty() {
            if let (Some(pace), Some(started)) = (this.pace, this.started) {
                let due =
                    started + pace.saturating_mul(u32::try_from(this.sent).unwrap_or(u32::MAX));
                let sleep = this
                    .sleep
                    .get_or_insert_with(|| Box::pin(tokio::time::sleep_until(due)));
                if sleep.as_mut().poll(context).is_pending() {
                    return Poll::Pending;
                }
                this.sleep = None;
            }
            if let Some(chunk) = this.chunks.pop_front() {
                if this.sent == 0 {
                    this.started = Some(Instant::now());
                }
                this.sent += 1;
                return Poll::Ready(Some(Ok(Frame::data(chunk))));
            }
        }
        match this.ending {
            Ending::Complete => return Poll::Ready(None),
            // Never woken: the connection stays open until the client closes it.
            Ending::Stall => return Poll::Pending,
            Ending::Abort => {}
        }
        if !this.flushed {
            this.flushed = true;
            context.waker().wake_by_ref();
            return Poll::Pending;
        }
        Poll::Ready(Some(Err(ScriptedDisconnect)))
    }

    fn is_end_stream(&self) -> bool {
        self.ending == Ending::Complete && self.chunks.is_empty()
    }

    fn size_hint(&self) -> SizeHint {
        if self.ending != Ending::Complete {
            return SizeHint::default();
        }
        let length = self.chunks.iter().map(Bytes::len).sum::<usize>();
        SizeHint::with_exact(u64::try_from(length).unwrap_or(u64::MAX))
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use http_body_util::BodyExt as _;
    use tokio::time::Instant;

    use super::ScriptBody;

    #[tokio::test(start_paused = true)]
    async fn paced_chunks_keep_their_schedule_when_the_reader_is_slow() {
        let pace = Duration::from_millis(36);
        let mut body = ScriptBody::complete((0..11).map(|i| i.to_string())).paced(Some(pace));
        let start = Instant::now();
        let mut got = 0;
        while let Some(frame) = body.frame().await {
            frame.expect("a chunk");
            got += 1;
            // Every chunk costs the reader 5 ms: it must not stretch the 36 ms schedule.
            tokio::time::advance(Duration::from_millis(5)).await;
        }
        assert_eq!(got, 11);
        let elapsed = start.elapsed();
        assert!(elapsed >= pace * 10, "{elapsed:?}");
        assert!(
            elapsed <= pace * 10 + Duration::from_millis(5),
            "{elapsed:?}"
        );
    }
}
