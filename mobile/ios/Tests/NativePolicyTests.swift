import Foundation

@main
struct NativePolicyTests {
    static func main() {
        let production = NativeOrigin("https://myscoutee.com/")!
        precondition(production.owns(URL(string: "https://myscoutee.com/game")))
        precondition(production.owns(scheme: "https", host: "MYSCOUTEE.COM", port: 443))
        precondition(!production.owns(scheme: "http", host: "myscoutee.com", port: 80))
        precondition(!production.owns(URL(string: "https://myscoutee.com.other.example")))
        precondition(!production.owns(URL(string: "https://myscoutee.com:9443/")))
        precondition(!production.owns(URL(string: "https://user@myscoutee.com/")))
        precondition(NativeOrigin("http://localhost:8080")!.owns(URL(string: "http://localhost:8080/game")))
        precondition(NativeOrigin("http://localhost:8080")!.owns(URL(string: "http://localhost:8081/")) == false)
        for invalid in ["http://myscoutee.com", "https://user@host", "file:///app", "https://a/b", "https://a?x"] {
            precondition(NativeOrigin(invalid) == nil)
        }
        precondition(NativeOrigin.canShare(URL(string: "https://myscoutee.com/game")!))
        precondition(!NativeOrigin.canShare(URL(string: "file:///private")!))
        precondition(!NativeOrigin.canOpen(URL(string: "javascript:alert(1)")!))
        precondition(NativeOrigin.canOpen(URL(string: "tel:1234")!))

        precondition(MobileBuild.newer("ios/10", installed: 2, previous: 9) == 10)
        precondition(MobileBuild.newer("ios/10", installed: 10, previous: 0) == nil)
        precondition(MobileBuild.newer("ios/10", installed: 2, previous: 10) == nil)
        for invalid in ["apk/20", "ios/01", "ios/2147483648", "ios/3?link=bad", "ios/-5", "ios/1"] {
            precondition(MobileBuild.newer(invalid, installed: 2, previous: 0) == nil)
        }
        precondition(MobileBuild.listing("123456")?.absoluteString == "https://apps.apple.com/app/id123456")
        precondition(MobileBuild.listing(nil) == nil)
        precondition(MobileBuild.listing("123?link=other") == nil)
        print("PASS local build hints, duplicate suppression and App Store navigation")

        var push = TokenRequests()
        precondition(push.begin() == .register)
        precondition(push.begin() == .wait)
        let first = push.generation
        precondition(push.registered())
        precondition(!push.registered())
        precondition(push.finish(first))
        precondition(!push.finish(first))
        precondition(push.begin() == .fetch)
        precondition(!push.finish(first))
        push.invalidate()
        precondition(push.finish(push.generation))
        precondition(push.begin() == .register)
        let retry = push.generation
        precondition(push.finish(retry))
        precondition(!push.registered())
        precondition(push.begin() == .fetch)
        precondition(!push.finish(retry))
        precondition(push.finish(push.generation))
        print("PASS Swift origin, sharing, APNs registration, duplicate callbacks, timeouts and retry")
    }
}
