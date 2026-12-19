pub const HUAWEI_PLATFORM: &str = "huawei-native";
pub const IOS_PLATFORM: &str = "ios-native";

pub struct PushDestination<'a> {
    pub token: &'a str,
    pub huawei: bool,
}
impl<'a> PushDestination<'a> {
    pub fn new(firebase: &'a str, huawei: &'a str) -> Result<Self, &'static str> {
        let (f, h) = (firebase.trim(), huawei.trim());
        if (!f.is_empty() && !h.is_empty())
            || f.starts_with("hms:")
            || f.starts_with("ios:")
            || h.encode_utf16().count() > 8188
        {
            return Err("invalid device push destination");
        }
        Ok(Self {
            token: if h.is_empty() { f } else { h },
            huawei: !h.is_empty(),
        })
    }
    pub fn address(&self) -> String {
        if self.huawei {
            format!("hms:{}", self.token)
        } else {
            self.token.to_owned()
        }
    }
    pub fn delivery_address(&self, platform: &str) -> String {
        if platform == IOS_PLATFORM && !self.token.is_empty() {
            format!("ios:{}", self.address())
        } else {
            self.address()
        }
    }
}
