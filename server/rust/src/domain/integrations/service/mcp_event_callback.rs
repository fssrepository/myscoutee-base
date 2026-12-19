use crate::common::bootstrap::Error;
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use ring::hmac;
use std::{
    net::{IpAddr, SocketAddr},
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::sync::{Semaphore, SemaphorePermit};
use url::Url;
use zeroize::Zeroizing;
pub fn public_address(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v) => {
            let [a, b, c, _] = v.octets();
            !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_documentation()
                && a != 0
                && a < 224
                && !matches!(
                    (a, b, c),
                    (100, 64..=127, _) | (192, 0, _) | (192, 88, 99) | (198, 18..=19, _)
                )
        }
        IpAddr::V6(v) => {
            let [a, b, c, d, ..] = v.octets();
            a & 0xe0 == 0x20
                && !matches!(
                    (a, b, c, d),
                    (32, 1, 0..=1, _) | (32, 1, 13, 184) | (32, 2, _, _) | (63, 255, 0..=15, _)
                )
        }
    }
}
pub fn callback_url(s: &str) -> Result<Url, Error> {
    let invalid = "invalid_callback_url";
    if s.encode_utf16().count() > 2048 || s.chars().any(|c| c.is_ascii_whitespace() || c == '\\') {
        return Err(invalid.into());
    }
    let authority = s
        .split_once("://")
        .ok_or(invalid)?
        .1
        .split(['/', '?', '#'])
        .next()
        .ok_or(invalid)?;
    let url = Url::parse(s).map_err(|_| invalid)?;
    if url.scheme() != "https"
        || authority.contains('@')
        || url.fragment().is_some()
        || url.port_or_known_default() != Some(443)
    {
        return Err(invalid.into());
    }
    match url.host().ok_or(invalid)? {
        url::Host::Ipv4(ip)
            if !public_address(ip.into())
                || authority.split(':').next() != Some(ip.to_string().as_str()) =>
        {
            Err(invalid.into())
        }
        url::Host::Ipv6(ip) if !public_address(ip.into()) => Err(invalid.into()),
        _ => Ok(url),
    }
}
pub fn sign(secret: &str, id: &str, timestamp: &str, body: &[u8]) -> Result<String, Error> {
    let invalid = "invalid_signing_secret";
    let encoded = secret
        .strip_prefix("whsec_")
        .filter(|_| secret.len() <= 96)
        .ok_or(invalid)?;
    let key = Zeroizing::new(
        STANDARD
            .decode(encoded)
            .or_else(|_| STANDARD_NO_PAD.decode(encoded))
            .map_err(|_| invalid)?,
    );
    if !(24..=64).contains(&key.len()) {
        return Err(invalid.into());
    }
    let mut ctx = hmac::Context::with_key(&hmac::Key::new(hmac::HMAC_SHA256, &key));
    ctx.update(format!("{id}.{timestamp}.").as_bytes());
    ctx.update(body);
    Ok(format!("v1,{}", STANDARD.encode(ctx.sign())))
}
struct Rate {
    refilled: Instant,
    permits: f64,
}
pub struct Callbacks {
    rate: f64,
    burst: f64,
    bucket: Mutex<Rate>,
    flight: Semaphore,
    verifications: Semaphore,
}
pub struct DeliveryPermit<'a> {
    _guard: SemaphorePermit<'a>,
    client: &'a Callbacks,
}
pub struct Request<'a> {
    pub url: &'a str,
    pub subscription_id: &'a str,
    pub message_id: &'a str,
    pub body: &'a [u8],
    pub secret: &'a str,
    pub previous_secret: Option<&'a str>,
    pub verification: bool,
}
pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
}
impl Default for Callbacks {
    fn default() -> Self {
        Self::new(4, 4, 8)
    }
}
impl Callbacks {
    pub fn new(rate: u32, burst: u32, concurrent: usize) -> Self {
        let burst = burst.clamp(1, 100) as f64;
        Self {
            rate: rate.clamp(1, 100) as f64,
            burst,
            bucket: Mutex::new(Rate {
                refilled: Instant::now(),
                permits: burst,
            }),
            flight: Semaphore::new(concurrent.clamp(1, 32)),
            verifications: Semaphore::new(2),
        }
    }
    fn rate_permit(&self) -> bool {
        let mut b = self.bucket.lock().unwrap();
        let now = Instant::now();
        b.permits =
            (b.permits + now.duration_since(b.refilled).as_secs_f64() * self.rate).min(self.burst);
        b.refilled = now;
        if b.permits < 1.0 {
            return false;
        }
        b.permits -= 1.0;
        true
    }
    pub fn reserve_delivery(&self) -> Option<DeliveryPermit<'_>> {
        let guard = self.flight.try_acquire().ok()?;
        self.rate_permit().then_some(DeliveryPermit {
            _guard: guard,
            client: self,
        })
    }
    pub async fn send(
        &self,
        v: Request<'_>,
        permit: Option<DeliveryPermit<'_>>,
    ) -> Result<Response, Error> {
        let url = callback_url(v.url)?;
        if v.body.len() > 262144 {
            return Err("payload_too_large".into());
        }
        let (_flight, _verification) = match permit.as_ref() {
            Some(p) if v.verification || !std::ptr::eq(p.client, self) => {
                return Err("invalid_delivery_permit".into());
            }
            Some(_) => (None, None),
            None => {
                if !self.rate_permit() {
                    return Err("throttled".into());
                }
                let check = if v.verification {
                    Some(self.verifications.try_acquire().map_err(|_| "throttled")?)
                } else {
                    None
                };
                (
                    Some(self.flight.try_acquire().map_err(|_| "throttled")?),
                    check,
                )
            }
        };
        tokio::time::timeout(Duration::from_secs(10), Self::post(url, v)).await?
    }
    async fn post(url: Url, v: Request<'_>) -> Result<Response, Error> {
        let mut client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(5));
        if let Some(url::Host::Domain(host)) = url.host() {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, 443)).await?.collect();
            if addrs.is_empty() || addrs.iter().any(|addr| !public_address(addr.ip())) {
                return Err("invalid_callback_url".into());
            }
            client = client.resolve_to_addrs(host, &addrs);
        }
        let ts = time::OffsetDateTime::now_utc().unix_timestamp().to_string();
        let mut signature = sign(v.secret, v.message_id, &ts, v.body)?;
        if let Some(old) = v.previous_secret {
            signature.push(' ');
            signature.push_str(&sign(old, v.message_id, &ts, v.body)?)
        }
        let mut res = client
            .build()?
            .post(url)
            .header("webhook-id", v.message_id)
            .header("webhook-timestamp", ts)
            .header("webhook-signature", signature)
            .header("X-MCP-Subscription-Id", v.subscription_id)
            .header("Accept", "application/json")
            .header("Content-Type", "application/json")
            .body(v.body.to_vec())
            .send()
            .await
            .map_err(|e| e.without_url())?;
        let mut body = Vec::new();
        while let Some(chunk) = res.chunk().await? {
            if chunk.len() > 4096 - body.len() {
                return Err("response_too_large".into());
            }
            body.extend_from_slice(&chunk)
        }
        Ok(Response {
            status: res.status().as_u16(),
            body,
        })
    }
}
