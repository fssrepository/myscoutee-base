import Foundation

struct NativeOrigin {
    let url: URL

    init?(_ value: String) {
        guard let url = URL(string: value), let host = url.host, !host.isEmpty,
              url.scheme == "https" || (url.scheme == "http" && ["localhost", "127.0.0.1", "[::1]"].contains(host)),
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.path.isEmpty || url.path == "/" else { return nil }
        self.url = url
    }

    func owns(scheme: String, host: String, port: Int) -> Bool {
        let standard = scheme == "https" ? 443 : 80
        return scheme == url.scheme && host.lowercased() == url.host?.lowercased()
            && (port == 0 ? standard : port) == (url.port ?? standard)
    }

    func owns(_ candidate: URL?) -> Bool {
        guard let other = candidate, other.user == nil, other.password == nil,
              let scheme = other.scheme, let host = other.host else { return false }
        return owns(scheme: scheme, host: host, port: other.port ?? 0)
    }

    static func canShare(_ url: URL) -> Bool {
        guard let scheme = url.scheme, let host = url.host, !host.isEmpty else { return false }
        return ["https", "http"].contains(scheme) && url.user == nil && url.password == nil
    }

    static func canOpen(_ url: URL) -> Bool {
        canShare(url) || ["mailto", "tel", "sms", "maps"].contains(url.scheme ?? "")
    }
}

// One APNs registration can serve concurrent requests from the session and the settings screen.
struct TokenRequests {
    enum Step: Equatable { case register, fetch, wait }
    private(set) var hasAPNsToken = false
    private(set) var generation = 0
    private(set) var active = false

    mutating func begin() -> Step {
        guard !active else { return .wait }
        active = true
        generation += 1
        return hasAPNsToken ? .fetch : .register
    }

    mutating func registered() -> Bool {
        let first = !hasAPNsToken
        hasAPNsToken = true
        return first && active
    }

    mutating func finish(_ attempt: Int) -> Bool {
        guard active && generation == attempt else { return false }
        active = false
        return true
    }

    mutating func invalidate() {
        hasAPNsToken = false
    }
}

// The server supplies a build number only. Store navigation is pinned to this app's own bundle.
enum MobileBuild {
    static func newer(_ hint: String, installed: Int, previous: Int) -> Int? {
        guard hint.hasPrefix("ios/"), let build = Int(hint.dropFirst(4)), hint == "ios/\(build)",
              installed > 0, build > max(installed, previous), build <= Int32.max else { return nil }
        return build
    }

    static func listing(_ identifier: String?) -> URL? {
        guard let identifier, let id = UInt64(identifier), id > 0, String(id) == identifier else { return nil }
        return URL(string: "https://apps.apple.com/app/id\(id)")
    }
}
