use super::email_provider_gateway::rejected;
use crate::domain::email::{EmailSendRequest, EmailSendResult};
use reqwest::{Client, header::HeaderMap};
use serde_json::{Value, json};
use std::{sync::LazyLock, time::Duration};

static CLIENT: LazyLock<Result<Client, reqwest::Error>> = LazyLock::new(|| {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .build()
});

fn retry_after(value: &str) -> i64 {
    if let Ok(seconds) = value.trim().parse::<i64>() {
        return seconds.max(0);
    }
    if let Ok(date) = chrono::DateTime::parse_from_rfc2822(value.trim()) {
        return (date.timestamp() - time::OffsetDateTime::now_utc().unix_timestamp()).max(0);
    }
    0
}
fn payload(q: &EmailSendRequest) -> Value {
    let mut content = vec![];
    for (kind, body) in [("text/plain", &q.text_body), ("text/html", &q.html_body)] {
        if !body.trim().is_empty() {
            content.push(json!({"type":kind,"value":body}))
        }
    }
    json!({
    "from":{"email":q.from_email.trim(),"name":q.from_name.trim()},
    "reply_to":{"email":q.reply_to.trim()},
    "subject":q.subject.trim(),
    "personalizations":[{"to":[{"email":q.to_email.trim(),"name":q.to_name.trim()}],"custom_args":q.metadata}],
    "content":content
    })
}
fn header<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .trim()
}
fn unknown() -> EmailSendResult {
    EmailSendResult::unknown(
        "Email provider response was not received; delivery outcome is unknown.".into(),
    )
}
pub(super) async fn send_grid(q: &EmailSendRequest, key: &str) -> EmailSendResult {
    if q.to_email.trim().is_empty() {
        return rejected("Missing recipient email.");
    }
    if key.trim().is_empty() {
        return rejected("Missing SendGrid API key.");
    }
    let endpoint = std::env::var("EMAIL_SENDGRID_ENDPOINT")
        .unwrap_or_else(|_| "https://api.sendgrid.com/v3/mail/send".into());
    send_to(q, key, &endpoint).await
}

async fn send_to(q: &EmailSendRequest, key: &str, endpoint: &str) -> EmailSendResult {
    if endpoint.trim().is_empty() {
        return rejected("Missing SendGrid endpoint.");
    }
    let Ok(client) = CLIENT.as_ref() else {
        return rejected("Email provider is unavailable.");
    };
    let mut response = match client
        .post(endpoint.trim())
        .bearer_auth(key.trim())
        .json(&payload(q))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) if e.is_builder() => return rejected("Invalid SendGrid endpoint."),
        Err(e) if e.is_connect() => {
            return EmailSendResult::retryable(
                "Unable to connect to the email provider.".into(),
                0,
            );
        }
        Err(_) => return unknown(),
    };
    let mut data = Vec::new();
    while data.len() < 65536 {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                data.extend_from_slice(&chunk[..chunk.len().min(65536 - data.len())])
            }
            Ok(None) => break,
            Err(_) => return unknown(),
        }
    }
    let status = response.status().as_u16();
    if response.status().is_success() {
        return EmailSendResult {
            accepted: true,
            provider_message_id: header(response.headers(), "x-message-id").into(),
            ..Default::default()
        };
    }
    if status == 429 || status >= 500 {
        return EmailSendResult::retryable(
            format!("SendGrid temporarily unavailable ({status})."),
            retry_after(header(response.headers(), "retry-after")),
        );
    }
    let raw = String::from_utf8_lossy(&data);
    let body = raw.trim();
    let preview = if body.chars().count() > 400 {
        format!("{}...", body.chars().take(397).collect::<String>())
    } else {
        body.to_owned()
    };
    rejected(&format!("SendGrid status {status}: {preview}"))
}

#[cfg(test)]
#[tokio::test]
async fn email_delivery_outcome() {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        for status in [
            "429 Too Many Requests\r\nRetry-After: 90",
            "",
            "202 Accepted\r\nX-Message-Id: delivered",
        ] {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut data = Vec::new();
            while !data.ends_with(b"\r\n\r\n") {
                data.push(stream.read_u8().await.unwrap());
            }
            let headers = String::from_utf8(data).unwrap().to_lowercase();
            assert!(headers.contains("authorization: bearer test"));
            let size: usize = headers
                .lines()
                .find_map(|s| s.strip_prefix("content-length: "))
                .unwrap()
                .parse()
                .unwrap();
            stream.read_exact(&mut vec![0; size]).await.unwrap();
            if !status.is_empty() {
                stream
                    .write_all(
                        format!(
                            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
            }
        }
    });
    let q = EmailSendRequest {
        to_email: "recipient@example.invalid".into(),
        text_body: "test".into(),
        ..Default::default()
    };
    let r = send_to(&q, "test", &url).await;
    assert!(r.retryable && !r.accepted && r.retry_after_seconds == 90);
    let r = send_to(&q, "test", &url).await;
    assert!(r.outcome_unknown && !r.retryable && !r.accepted);
    let r = send_to(&q, "test", &url).await;
    assert!(r.accepted && r.provider_message_id == "delivered");
    server.await.unwrap();
}
