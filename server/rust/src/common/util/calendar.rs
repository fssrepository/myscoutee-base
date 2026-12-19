use chrono::{DateTime, LocalResult, NaiveDateTime, Offset, TimeZone, Utc};
use chrono_tz::{GapInfo, Tz};

// ZonedDateTime keeps the previous offset on calendar arithmetic. For a new
// slot use the earlier offset in overlaps and move forward through gaps.
pub fn resolve_local_time(
    wall: NaiveDateTime,
    zone: Tz,
    preferred: Option<i32>,
) -> Option<DateTime<Utc>> {
    let local = match zone.from_local_datetime(&wall) {
        LocalResult::Single(t) => t,
        LocalResult::Ambiguous(a, b) => {
            if preferred == Some(b.offset().fix().local_minus_utc()) {
                b
            } else {
                a
            }
        }
        LocalResult::None => {
            let (_, before) = GapInfo::new(&wall, &zone)?.begin?;
            return Some(wall.checked_sub_offset(before.fix())?.and_utc());
        }
    };
    Some(local.to_utc())
}

pub fn system_time_zone() -> Tz {
    std::env::var("TZ")
        .ok()
        .or_else(|| {
            std::fs::read_link("/etc/localtime")
                .ok()?
                .to_str()?
                .split_once("/zoneinfo/")
                .map(|(_, z)| z.to_owned())
        })
        .and_then(|s| s.parse().ok())
        .unwrap_or(Tz::UTC)
}
