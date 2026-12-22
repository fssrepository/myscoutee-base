import UIKit
import CryptoKit
import FirebaseCore
import GoogleSignIn
import FacebookCore
import FacebookLogin

@MainActor
final class NativeLogin {
    static var facebookConfigured: Bool {
        Bundle.main.object(forInfoDictionaryKey: "FacebookAppID") != nil
    }
    private var signingIn = false
    private lazy var facebook = LoginManager()

    func signIn(_ provider: String, projectID: String, from view: UIViewController,
                reply: @escaping ([String: Any]) -> Void) {
        guard !signingIn else { reply(["error": "operation-in-progress"]); return }
        guard !projectID.isEmpty, projectID == FirebaseApp.app()?.options.projectID else {
            reply(["error": "native-auth-configuration-invalid"])
            return
        }
        signingIn = true
        let finish: ([String: Any]) -> Void = { result in
            self.signingIn = false
            reply(result)
        }
        switch provider {
        case "google" where GIDSignIn.sharedInstance.configuration != nil:
            GIDSignIn.sharedInstance.signIn(withPresenting: view) { result, error in
                guard let user = result?.user, let token = user.idToken?.tokenString else {
                    let cancelled = (error as NSError?)?.code == GIDSignInError.Code.canceled.rawValue
                    finish(["error": cancelled ? "ERROR_WEB_CONTEXT_CANCELED" : "native-auth-failed"])
                    return
                }
                finish(["credential": ["providerId": "google.com", "idToken": token,
                                        "accessToken": user.accessToken.tokenString]])
            }
        case "facebook" where Self.facebookConfigured:
            let nonce = UUID().uuidString + UUID().uuidString
            let digest = SHA256.hash(data: Data(nonce.utf8)).map { String(format: "%02x", $0) }.joined()
            guard let config = LoginConfiguration(permissions: ["public_profile", "email"],
                                                  tracking: .limited, nonce: digest) else {
                finish(["error": "native-auth-configuration-invalid"])
                return
            }
            facebook.logIn(viewController: view, configuration: config) { result in
                switch result {
                case .success:
                    guard let token = AuthenticationToken.current?.tokenString else {
                        finish(["error": "native-auth-failed"])
                        return
                    }
                    finish(["credential": ["providerId": "facebook.com", "idToken": token, "rawNonce": nonce]])
                case .cancelled: finish(["error": "ERROR_WEB_CONTEXT_CANCELED"])
                case .failed: finish(["error": "native-auth-failed"])
                }
            }
        default:
            finish(["error": "native-auth-configuration-invalid"])
        }
    }

    func signOut() {
        GIDSignIn.sharedInstance.signOut()
        if Self.facebookConfigured { facebook.logOut() }
    }
}
