import UIKit
import WebKit
import AVFoundation

final class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    private let push = AppDelegate.notifications
    private let login = NativeLogin()
    private var origin: NativeOrigin!
    private var webView: WKWebView!
    private var entry: Data!
    private var loadingURL: URL?
    private let serverPaths = Bundle.main.object(forInfoDictionaryKey: "ServerPaths") as? [String] ?? []

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        guard let value = Bundle.main.object(forInfoDictionaryKey: "MobileOrigin") as? String,
              let origin = NativeOrigin(value),
              let page = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "AppResources"),
              let data = try? Data(contentsOf: page, options: .mappedIfSafe),
              let file = Bundle.main.url(forResource: "bridge", withExtension: "js"),
              let source = try? String(contentsOf: file, encoding: .utf8) else {
            let label = UILabel(frame: view.bounds)
            label.text = "MyScoutee could not load its bundled resources."
            label.textAlignment = .center
            label.numberOfLines = 0
            view.addSubview(label)
            return
        }
        self.origin = origin
        entry = data
        let config = WKWebViewConfiguration()
        let app = Bundle.main.bundleIdentifier.map { "MyScouteeApp/\($0) " } ?? ""
        config.applicationNameForUserAgent = app + "MyScouteeMobile/iOS MyScouteeBuild/ios/\(push.installedBuild)"
        config.allowsInlineMediaPlayback = true
        let script = source.replacingOccurrences(of: "__PUSH_CONFIGURED__", with: String(push.configured))
        config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart,
                                                               forMainFrameOnly: true))
        config.userContentController.addScriptMessageHandler(Bridge(self), contentWorld: .page, name: "myscoutee")
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        view.addSubview(webView)
        let area = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: area.topAnchor),
            webView.bottomAnchor.constraint(equalTo: area.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: area.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: area.trailingAnchor)
        ])
        push.onTokenChange = { [weak self] in self?.notify("myscoutee-native-token-changed") }
        loadPage(origin.url)
    }

    // WebKit supplies the configured HTTPS origin to the local Angular document.
    // Relative API calls, cookies and WebSockets keep their usual server origin.
    private func loadPage(_ url: URL) {
        loadingURL = url
        let response = URLResponse(url: url, mimeType: "text/html",
                                   expectedContentLength: entry.count, textEncodingName: "utf-8")
        webView.loadSimulatedRequest(URLRequest(url: url), response: response, responseData: entry)
    }

    private func notify(_ event: String) {
        guard let webView, origin.owns(webView.url) else { return }
        webView.callAsyncJavaScript("window.dispatchEvent(new Event(name))",
                                    arguments: ["name": event], in: nil, in: .page, completionHandler: nil)
    }

    func refreshPermissions() { notify("focus") }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loadPage(origin.owns(webView.url) ? webView.url! : origin.url)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if action.targetFrame?.isMainFrame == false {
            decisionHandler(.allow)
            return
        }
        if loadingURL == url && action.targetFrame?.isMainFrame == true {
            loadingURL = nil
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        guard action.sourceFrame.isMainFrame else { return }
        if origin.owns(url), action.request.httpMethod == "GET",
           !url.path.hasPrefix("/api/"), !url.path.hasPrefix("/media/"), !serverPaths.contains(where: { url.path.hasPrefix($0) }) {
            loadPage(url)
        } else if NativeOrigin.canOpen(url), action.navigationType == .linkActivated || action.targetFrame == nil {
            UIApplication.shared.open(url)
        }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor requester: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        guard trusted(frame), origin.owns(scheme: requester.protocol, host: requester.host, port: requester.port) else {
            decisionHandler(.deny)
            return
        }
        Task {
            let devices: [AVMediaType]
            switch type {
            case .camera: devices = [.video]
            case .microphone: devices = [.audio]
            case .cameraAndMicrophone: devices = [.video, .audio]
            @unknown default: decisionHandler(.deny); return
            }
            for device in devices {
                guard await AVCaptureDevice.requestAccess(for: device) else { decisionHandler(.deny); return }
            }
            decisionHandler(trusted(frame) ? .grant : .deny)
        }
    }

    private func trusted(_ frame: WKFrameInfo) -> Bool {
        let security = frame.securityOrigin
        return frame.isMainFrame && origin.owns(webView.url)
            && origin.owns(scheme: security.protocol, host: security.host, port: security.port)
    }

    private func share(_ body: [String: String]) {
        guard let value = body["url"], let url = URL(string: value), NativeOrigin.canShare(url),
              presentedViewController == nil else { return }
        let text = [body["title"], body["text"]].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
        let sheet = UIActivityViewController(activityItems: [text, url], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = view
        sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
        present(sheet, animated: true)
    }

    @MainActor private final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
        weak var owner: WebViewController?
        init(_ owner: WebViewController) { self.owner = owner }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                                   replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
            guard let owner, owner.trusted(message.frameInfo), let body = message.body as? [String: String],
                  let method = body["method"] else { replyHandler(nil, "untrusted-request"); return }
            switch method {
            case "share":
                owner.share(body)
                replyHandler(true, nil)
            case "signIn":
                owner.login.signIn(body["provider"] ?? "", projectID: body["projectId"] ?? "", from: owner) {
                    replyHandler($0, nil)
                }
            case "signOut":
                owner.login.signOut()
                replyHandler(true, nil)
            case "getNotificationPermission", "requestNotificationPermission":
                owner.push.permission(prompt: method == "requestNotificationPermission") { replyHandler($0, nil) }
            case "checkAppUpdate":
                owner.push.acceptUpdate(body["build"] ?? "")
                replyHandler(true, nil)
            case "getMessagingToken":
                owner.push.token { replyHandler($0, nil) }
            default:
                replyHandler(nil, "unsupported-method")
            }
        }
    }
}
