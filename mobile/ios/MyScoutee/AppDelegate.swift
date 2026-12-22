import UIKit
import FirebaseCore
import FirebaseMessaging
import GoogleSignIn
import FacebookCore

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    static let notifications = PushNotifications()

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        Self.notifications.prepareLocalUpdates()
        if let file = Bundle.main.path(forResource: "GoogleService-Info", ofType: "plist", inDirectory: "AppResources"),
           let config = FirebaseOptions(contentsOfFile: file), config.bundleID == Bundle.main.bundleIdentifier {
            FirebaseApp.configure(options: config)
            if let clientID = config.clientID {
                GIDSignIn.sharedInstance.configuration = GIDConfiguration(clientID: clientID)
            }
            Self.notifications.configure()
        }
        if NativeLogin.facebookConfigured {
            ApplicationDelegate.shared.application(application, didFinishLaunchingWithOptions: options)
        }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        Self.notifications.registered(token)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Self.notifications.registrationFailed()
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        let controller = WebViewController()
        window.rootViewController = controller
        self.window = window
        window.makeKeyAndVisible()
        self.scene(scene, openURLContexts: options.urlContexts)
    }

    func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
        for context in contexts {
            if GIDSignIn.sharedInstance.handle(context.url) { continue }
            if NativeLogin.facebookConfigured {
                ApplicationDelegate.shared.application(UIApplication.shared, open: context.url,
                    sourceApplication: context.options.sourceApplication, annotation: context.options.annotation)
            }
        }
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        (window?.rootViewController as? WebViewController)?.refreshPermissions()
        AppDelegate.notifications.showUpdateIfAllowed()
    }
}
