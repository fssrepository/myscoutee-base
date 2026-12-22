import UIKit
import UserNotifications
import FirebaseMessaging

@MainActor
final class PushNotifications: NSObject, MessagingDelegate, UNUserNotificationCenterDelegate {
    typealias Reply = ([String: String]) -> Void
    private(set) var configured = false
    var onTokenChange: (() -> Void)?
    private var state = TokenRequests()
    private var waiters: [Reply] = []
    private var lastToken: String?

    private nonisolated static let updateID = "myscoutee-app-update"
    let installedBuild = Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0
    private let listing = MobileBuild.listing(Bundle.main.object(forInfoDictionaryKey: "AppStoreID") as? String)
    private var pendingBuild: Int?
    private var posting = false

    func prepareLocalUpdates() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let last = UserDefaults.standard.integer(forKey: Self.updateID)
        if last > 0 && last <= installedBuild {
            center.removeDeliveredNotifications(withIdentifiers: [Self.updateID])
        }
    }

    func acceptUpdate(_ hint: String) {
        let last = UserDefaults.standard.integer(forKey: Self.updateID)
        guard listing != nil, let next = MobileBuild.newer(hint, installed: installedBuild,
                                                         previous: max(last, pendingBuild ?? 0)) else { return }
        pendingBuild = next
        showUpdateIfAllowed()
    }

    func showUpdateIfAllowed() {
        guard pendingBuild != nil, !posting, UIApplication.shared.applicationState == .active else { return }
        posting = true
        Task {
            defer { posting = false }
            let center = UNUserNotificationCenter.current()
            let settings = await center.notificationSettings()
            guard [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus),
                  settings.notificationCenterSetting == .enabled,
                  UIApplication.shared.applicationState == .active, let build = pendingBuild else { return }
            let content = UNMutableNotificationContent()
            content.title = NSLocalizedString("update_available", comment: "Local app update title")
            content.body = NSLocalizedString("update_action", comment: "Open the App Store")
            content.interruptionLevel = .passive
            do {
                try await center.add(UNNotificationRequest(identifier: Self.updateID, content: content, trigger: nil))
                UserDefaults.standard.set(build, forKey: Self.updateID)
                if pendingBuild == build { pendingBuild = nil }
            } catch {
                // Leave the hint pending until the next foreground transition.
            }
        }
    }

    func configure() {
        configured = true
        Messaging.messaging().delegate = self
    }

    func permission(prompt: Bool, reply: @escaping Reply) {
        guard configured else { reply(["error": "missing-firebase-configuration"]); return }
        Task {
            let center = UNUserNotificationCenter.current()
            if prompt {
                do { _ = try await center.requestAuthorization(options: [.alert, .sound, .badge]) }
                catch { reply(["error": "notification-permission-failed"]); return }
            }
            let settings = await center.notificationSettings()
            if prompt { showUpdateIfAllowed() }
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral: reply(["permission": "granted"])
            case .denied: reply(["permission": "denied"])
            default: reply(["permission": "default"])
            }
        }
    }

    func token(reply: @escaping Reply) {
        permission(prompt: false) { [weak self] result in
            guard let self, result["permission"] == "granted" else {
                reply(["error": "notification-permission-required"])
                return
            }
            self.waiters.append(reply)
            let step = self.state.begin()
            let generation = self.state.generation
            guard step != .wait else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 25) { [weak self] in
                self?.complete(generation, token: nil)
            }
            if step == .register {
                UIApplication.shared.registerForRemoteNotifications()
            } else {
                self.fetch(generation)
            }
        }
    }

    func registered(_ deviceToken: Data) {
        guard configured else { return }
        // FirebaseAppDelegateProxyEnabled is off, so associate the APNs token explicitly.
        Messaging.messaging().apnsToken = deviceToken
        Messaging.messaging().isAutoInitEnabled = true
        if state.registered() { fetch(state.generation) }
    }

    func registrationFailed() {
        state.invalidate()
        complete(state.generation, token: nil)
    }

    private func fetch(_ generation: Int) {
        Messaging.messaging().token { [weak self] token, _ in
            DispatchQueue.main.async { self?.complete(generation, token: token) }
        }
    }

    private func complete(_ generation: Int, token: String?) {
        guard state.finish(generation) else { return }
        let pending = waiters
        waiters.removeAll()
        if let token, !token.isEmpty {
            lastToken = token
            for reply in pending { reply(["token": token]) }
        } else {
            for reply in pending { reply(["error": "firebase-token-unavailable"]) }
        }
    }

    nonisolated func messaging(_ messaging: Messaging, didReceiveRegistrationToken token: String?) {
        guard let token, !token.isEmpty else { return }
        Task { @MainActor in
            guard self.state.hasAPNsToken, !self.state.active, self.lastToken != token else { return }
            self.onTokenChange?()
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        // The foreground chat already renders incoming messages over its WebSocket.
        let request = notification.request
        completionHandler(request.identifier == Self.updateID && request.trigger == nil ? [.list] : [])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void) {
        let request = response.notification.request
        guard request.identifier == Self.updateID, request.trigger == nil,
              response.actionIdentifier == UNNotificationDefaultActionIdentifier else {
            completionHandler()
            return
        }
        Task { @MainActor in
            if let listing { UIApplication.shared.open(listing) }
            completionHandler()
        }
    }
}
