//! The rest of an upload that the server has already answered.
//!
//! An answer before the end of the upload, such as "unknown tool", makes hyper
//! close the connection while the client still sends. The client's system then
//! discards the answer, and Firefox over plain HTTP or curl report a network
//! error instead of the reason. So the rest is read and thrown away for a while,
//! like nginx's `lingering_close`. The answer does not wait for that, but
//! browsers show it only once they have sent everything. HTTP/2 needs none of
//! this: there the server can stop an upload and keep the connection.

use std::pin::Pin;
use std::task::{ready, Context, Poll};
use std::time::Duration;

use axum::body::{Body, BodyDataStream, Bytes, HttpBody};
use axum::extract::Request;
use axum::http::{header::EXPECT, Version};
use futures_util::{Stream, StreamExt};
use tokio::time::timeout;

/// Longest time that the server reads on.
const LONGEST: Duration = Duration::from_secs(60);
/// It ends earlier when nothing arrives for this long.
const SILENCE: Duration = Duration::from_secs(5);

/// Middleware: reads on when the request's body is dropped before its end.
pub async fn read_on(request: Request) -> Request {
    if request.version() == Version::HTTP_2 {
        return request;
    }
    // Such a client sends the body only once the server starts to read it.
    let waits = request.headers().contains_key(EXPECT);
    request.map(|body| {
        if body.is_end_stream() {
            return body;
        }
        Body::from_stream(Upload {
            rest: Some(body.into_data_stream()),
            sent: !waits,
        })
    })
}

struct Upload {
    /// `None` after the end.
    rest: Option<BodyDataStream>,
    /// The client sends the body, or has sent it.
    sent: bool,
}

impl Stream for Upload {
    type Item = Result<Bytes, axum::Error>;

    fn poll_next(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.sent = true;
        let Some(rest) = &mut self.rest else {
            return Poll::Ready(None);
        };
        let piece = ready!(rest.poll_next_unpin(context));
        if !matches!(piece, Some(Ok(_))) {
            self.rest = None;
        }
        Poll::Ready(piece)
    }
}

impl Drop for Upload {
    fn drop(&mut self) {
        let Some(mut rest) = self.rest.take().filter(|_| self.sent) else {
            return;
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        runtime.spawn(timeout(LONGEST, async move {
            while let Ok(Some(Ok(_))) = timeout(SILENCE, rest.next()).await {}
        }));
    }
}
