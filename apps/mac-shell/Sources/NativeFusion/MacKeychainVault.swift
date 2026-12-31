import Foundation
import LocalAuthentication
import Security

/// Inspects the running binary's Apple code signature and returns its TeamIdentifier if signed
/// with a real Apple Developer certificate (nil for unsigned or ad-hoc `codesign --sign -` builds).
func currentBinaryAppleTeamIdentifier() -> String? {
    var code: SecCode?
    guard SecCodeCopySelf([], &code) == errSecSuccess, let selfCode = code else {
        return nil
    }
    var staticCode: SecStaticCode?
    guard SecCodeCopyStaticCode(selfCode, [], &staticCode) == errSecSuccess, let sCode = staticCode else {
        return nil
    }
    var infoCF: CFDictionary?
    let flags = SecCSFlags(rawValue: kSecCSSigningInformation)
    guard SecCodeCopySigningInformation(sCode, flags, &infoCF) == errSecSuccess,
          let info = infoCF as? [String: Any] else {
        return nil
    }
    if let team = info[kSecCodeInfoTeamIdentifier as String] as? String {
        let trimmed = team.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
    return nil
}

/// Zero-prompt macOS Keychain secret store used by signed Apple Developer release builds.
/// - Prefers Apple's modern Data Protection Keychain (`kSecUseDataProtectionKeychain: true`),
///   which never displays legacy Login Keychain password dialogs.
/// - Any legacy Login Keychain fallback read strictly sets `LAContext.interactionNotAllowed = true`
///   so macOS can NEVER pop a blocking password prompt on startup.
enum MacKeychainVault {
    private static func isValidAccount(_ account: String) -> Bool {
        guard !account.isEmpty, account.count <= 128, !account.hasPrefix("."), !account.contains("..") else {
            return false
        }
        return account.unicodeScalars.allSatisfy { scalar in
            CharacterSet.alphanumerics.contains(scalar) || scalar == "-" || scalar == "_" || scalar == "."
        }
    }

    private static func nonInteractiveAuthContext() -> LAContext {
        let ctx = LAContext()
        ctx.interactionNotAllowed = true
        return ctx
    }

    enum GetResult {
        case found(String)
        case notFound
        case error(OSStatus)
    }

    static func get(account: String, service: String) -> GetResult {
        guard isValidAccount(account) else { return .error(errSecParam) }

        // 1. Prefer modern Data Protection Keychain (zero Login Keychain prompts)
        let dpQuery: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecUseDataProtectionKeychain: kCFBooleanTrue as Any,
            kSecReturnData: kCFBooleanTrue as Any,
            kSecMatchLimit: kSecMatchLimitOne,
        ]
        var dpResult: CFTypeRef?
        let dpStatus = SecItemCopyMatching(dpQuery as CFDictionary, &dpResult)
        if dpStatus == errSecSuccess,
           let data = dpResult as? Data,
           let secret = String(data: data, encoding: .utf8) {
            return .found(secret)
        }

        // 2. Non-interactive fallback read for legacy Login Keychain items (NEVER blocks with UI prompt)
        let legacyQuery: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecUseAuthenticationContext: nonInteractiveAuthContext(),
            kSecReturnData: kCFBooleanTrue as Any,
            kSecMatchLimit: kSecMatchLimitOne,
        ]
        var legacyResult: CFTypeRef?
        let legacyStatus = SecItemCopyMatching(legacyQuery as CFDictionary, &legacyResult)
        if legacyStatus == errSecSuccess,
           let data = legacyResult as? Data,
           let secret = String(data: data, encoding: .utf8) {
            return .found(secret)
        }
        if legacyStatus == errSecItemNotFound || legacyStatus == errSecInteractionNotAllowed {
            return .notFound
        }
        return .error(legacyStatus)
    }

    static func set(account: String, secret: String, service: String) -> Bool {
        guard isValidAccount(account), let data = secret.data(using: .utf8) else { return false }

        // Prefer Data Protection Keychain on Apple Developer signed binaries
        if setInKeychain(account: account, data: data, service: service, useDataProtection: true) {
            return true
        }
        // Fallback strictly non-interactive so we never block the background daemon with a password sheet
        return setInKeychain(account: account, data: data, service: service, useDataProtection: false)
    }

    private static func setInKeychain(
        account: String,
        data: Data,
        service: String,
        useDataProtection: Bool
    ) -> Bool {
        var query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
        ]
        if useDataProtection {
            query[kSecUseDataProtectionKeychain] = kCFBooleanTrue as Any
        } else {
            query[kSecUseAuthenticationContext] = nonInteractiveAuthContext()
        }
        let attributes: [CFString: Any] = [
            kSecValueData: data,
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecSuccess {
            return true
        }
        if updateStatus == errSecItemNotFound {
            var addQuery = query
            addQuery[kSecValueData] = data
            addQuery[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            return SecItemAdd(addQuery as CFDictionary, nil) == errSecSuccess
        }
        return false
    }

    static func delete(account: String, service: String) -> Bool {
        guard isValidAccount(account) else { return false }
        let dpQuery: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecUseDataProtectionKeychain: kCFBooleanTrue as Any,
        ]
        let dpStatus = SecItemDelete(dpQuery as CFDictionary)

        let legacyQuery: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecUseAuthenticationContext: nonInteractiveAuthContext(),
        ]
        let legacyStatus = SecItemDelete(legacyQuery as CFDictionary)
        let dpOk = dpStatus == errSecSuccess || dpStatus == errSecItemNotFound || dpStatus == errSecMissingEntitlement
        let legacyOk = legacyStatus == errSecSuccess || legacyStatus == errSecItemNotFound || legacyStatus == errSecInteractionNotAllowed
        return dpOk && legacyOk
    }

    /// Handles `--hi0-vault get|set|delete <account> [--data-dir <dir>]` invoked by wland-hub.
    /// Secrets are read strictly from stdin for `set` so they never appear in argv or process lists.
    static func handleCliIfRequested(_ args: [String]) -> Int32? {
        let request: Hi0VaultCliRequest
        switch parseHi0VaultCliArgs(args) {
        case .notRequested:
            return nil
        case .invalid:
            return 1
        case .valid(let parsed):
            request = parsed
        }
        let service = resolveHi0KeychainService(dataDirOverride: request.dataDirOverride)
        switch request.action {
        case "get":
            switch get(account: request.account, service: service) {
            case .found(let secret):
                if let out = secret.data(using: .utf8) {
                    do {
                        try FileHandle.standardOutput.write(contentsOf: out)
                    } catch {
                        return 1
                    }
                }
                return 0
            case .notFound:
                return 2
            case .error:
                return 1
            }
        case "set":
            let stdinData: Data
            do {
                stdinData = try FileHandle.standardInput.readToEnd() ?? Data()
            } catch {
                return 1
            }
            let secret = (String(data: stdinData, encoding: .utf8) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !secret.isEmpty else { return 1 }
            return set(account: request.account, secret: secret, service: service) ? 0 : 1
        case "delete":
            return delete(account: request.account, service: service) ? 0 : 1
        default:
            return 1
        }
    }
}
