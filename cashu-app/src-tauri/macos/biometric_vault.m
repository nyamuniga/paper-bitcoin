#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static NSString *const kServiceDP = @"io.cashu.physical.biometric.dp";
static NSString *const kServiceLogin = @"io.cashu.physical.biometric.login";
static NSString *const kAccountPassphrase = @"wallet-passphrase-v1";
static NSString *const kAccountDomainState = @"wallet-biometric-domain-v1";

typedef struct {
    int32_t code;            // 0 = ok, 1 = cancelled, 2 = invalidated, 3 = lockout, 4 = unavailable, 5 = error
    int32_t security_tier;   // 0 = unavailable, 1 = hardware_gated, 2 = os_prompt_keychain
    char *secret;            // heap UTF-8 secret (caller frees via bitnotes_biometric_free_result)
    char *error_message;     // heap UTF-8 error message
} BitnotesBiometricResult;

typedef struct {
    int32_t supported;       // 0 or 1
    int32_t enrolled;        // 0 or 1
    int32_t biometry_type;   // 0 = none, 1 = touchId, 2 = faceId, 3 = opticId, 4 = biometric
    char *reason;            // heap UTF-8 reason if unavailable
} BitnotesBiometricStatusC;

static char *dup_nsstring(NSString *str) {
    if (!str) return NULL;
    const char *utf8 = [str UTF8String];
    if (!utf8) return NULL;
    size_t len = strlen(utf8);
    char *copy = (char *)malloc(len + 1);
    if (!copy) return NULL;
    memcpy(copy, utf8, len + 1);
    return copy;
}

static void zeroize_and_free(char *ptr) {
    if (!ptr) return;
    size_t len = strlen(ptr);
    if (len > 0) {
        memset_s(ptr, len, 0, len);
    }
    free(ptr);
}

void bitnotes_biometric_free_result(BitnotesBiometricResult res) {
    zeroize_and_free(res.secret);
    zeroize_and_free(res.error_message);
}

void bitnotes_biometric_free_status(BitnotesBiometricStatusC status) {
    zeroize_and_free(status.reason);
}

static int32_t map_biometry_type(LAContext *ctx) {
    // Avoid Objective-C `@available(...)` checks here: clang emits calls to
    // `___isPlatformVersionAtLeast` from libclang_rt.osx.a, which Rust's
    // `-nodefaultlibs` linker invocation does not link in release builds.
    if (![ctx respondsToSelector:@selector(biometryType)]) {
        return 0;
    }
    NSInteger rawType = (NSInteger)ctx.biometryType;
    if (rawType == (NSInteger)LABiometryTypeTouchID) {
        return 1;
    }
    if (rawType == (NSInteger)LABiometryTypeFaceID) {
        return 2;
    }
    // LABiometryTypeOpticID = 4 (macOS 15.0+ / visionOS)
    if (rawType == 4) {
        return 3;
    }
    return 0;
}

static int32_t map_la_error_code(NSError *error) {
    if (!error) return 5;
    switch (error.code) {
        case LAErrorUserCancel:
        case LAErrorAppCancel:
        case LAErrorSystemCancel:
        case LAErrorUserFallback:
            return 1; // cancelled
        case LAErrorBiometryLockout:
            return 3; // lockout
        case LAErrorBiometryNotAvailable:
        case LAErrorBiometryNotEnrolled:
        case LAErrorPasscodeNotSet:
            return 4; // unavailable
        default:
            return 5;
    }
}

BitnotesBiometricStatusC bitnotes_macos_biometric_status(void) {
    BitnotesBiometricStatusC out = {0, 0, 0, NULL};
    @autoreleasepool {
        LAContext *ctx = [[LAContext alloc] init];
        NSError *error = nil;
        BOOL ok = [ctx canEvaluatePolicy:LAPolicyDeviceOwnerAuthenticationWithBiometrics error:&error];
        out.biometry_type = map_biometry_type(ctx);
        if (ok) {
            out.supported = 1;
            out.enrolled = 1;
        } else if (error) {
            if (error.code == LAErrorBiometryNotEnrolled) {
                out.supported = 1;
                out.enrolled = 0;
                out.reason = dup_nsstring(@"Set up Touch ID in macOS System Settings to enable biometric unlock.");
            } else if (error.code == LAErrorBiometryLockout) {
                out.supported = 1;
                out.enrolled = 1;
                out.reason = dup_nsstring(@"Touch ID is temporarily locked. Unlock with your passphrase first.");
            } else if (error.code == LAErrorBiometryNotAvailable) {
                out.supported = 0;
                out.enrolled = 0;
                out.reason = dup_nsstring(@"Touch ID is not available on this Mac.");
            } else {
                out.supported = 0;
                out.enrolled = 0;
                out.reason = dup_nsstring(error.localizedDescription ?: @"Biometric authentication is unavailable.");
            }
        }
    }
    return out;
}

static BOOL evaluate_strict_biometrics(LAContext *ctx, NSString *reason, int32_t *outCode, NSString **outErr) {
    // Empty fallback title hides macOS password fallback so strict biometrics is enforced;
    // cancelling returns the user to their BitNotes wallet passphrase.
    ctx.localizedFallbackTitle = @"";
    NSError *canErr = nil;
    if (![ctx canEvaluatePolicy:LAPolicyDeviceOwnerAuthenticationWithBiometrics error:&canErr]) {
        *outCode = map_la_error_code(canErr);
        *outErr = canErr.localizedDescription ?: @"Biometric authentication is unavailable.";
        return NO;
    }

    __block BOOL authSuccess = NO;
    __block NSError *authErr = nil;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    [ctx evaluatePolicy:LAPolicyDeviceOwnerAuthenticationWithBiometrics
        localizedReason:reason
                  reply:^(BOOL success, NSError *_Nullable error) {
                      authSuccess = success;
                      authErr = error;
                      dispatch_semaphore_signal(sem);
                  }];
    dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);

    if (!authSuccess) {
        *outCode = map_la_error_code(authErr);
        *outErr = authErr.localizedDescription ?: @"Biometric authentication was cancelled.";
        return NO;
    }
    return YES;
}

static void delete_all_keychain_items(void) {
    NSDictionary *dpQuery = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: kServiceDP,
        (__bridge id)kSecAttrAccount: kAccountPassphrase,
        (__bridge id)kSecUseDataProtectionKeychain: @YES,
    };
    SecItemDelete((__bridge CFDictionaryRef)dpQuery);

    NSDictionary *loginQuery = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: kServiceLogin,
        (__bridge id)kSecAttrAccount: kAccountPassphrase,
    };
    SecItemDelete((__bridge CFDictionaryRef)loginQuery);

    NSDictionary *domainQuery = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: kServiceLogin,
        (__bridge id)kSecAttrAccount: kAccountDomainState,
    };
    SecItemDelete((__bridge CFDictionaryRef)domainQuery);
}

void bitnotes_macos_biometric_clear(void) {
    @autoreleasepool {
        delete_all_keychain_items();
    }
}

BitnotesBiometricResult bitnotes_macos_biometric_enroll(const char *secret_utf8, const char *reason_utf8) {
    BitnotesBiometricResult res = {5, 0, NULL, NULL};
    if (!secret_utf8 || strlen(secret_utf8) == 0) {
        res.error_message = dup_nsstring(@"Passphrase cannot be empty.");
        return res;
    }

    @autoreleasepool {
        NSString *reason = reason_utf8
            ? [NSString stringWithUTF8String:reason_utf8]
            : @"Enable Touch ID to unlock BitNotes";
        LAContext *ctx = [[LAContext alloc] init];
        int32_t laCode = 0;
        NSString *laErr = nil;
        if (!evaluate_strict_biometrics(ctx, reason, &laCode, &laErr)) {
            res.code = laCode;
            res.error_message = dup_nsstring(laErr);
            return res;
        }

        NSData *secretData = [NSData dataWithBytes:secret_utf8 length:strlen(secret_utf8)];
        delete_all_keychain_items();

        // Tier 1: Data Protection Keychain with kSecAccessControlBiometryCurrentSet
        CFErrorRef acErr = NULL;
        SecAccessControlRef accessControl = SecAccessControlCreateWithFlags(
            kCFAllocatorDefault,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            kSecAccessControlBiometryCurrentSet,
            &acErr
        );
        if (accessControl) {
            NSDictionary *dpAdd = @{
                (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
                (__bridge id)kSecAttrService: kServiceDP,
                (__bridge id)kSecAttrAccount: kAccountPassphrase,
                (__bridge id)kSecValueData: secretData,
                (__bridge id)kSecAttrAccessControl: (__bridge id)accessControl,
                (__bridge id)kSecUseDataProtectionKeychain: @YES,
                (__bridge id)kSecUseAuthenticationContext: ctx,
            };
            OSStatus dpStatus = SecItemAdd((__bridge CFDictionaryRef)dpAdd, NULL);
            CFRelease(accessControl);
            if (dpStatus == errSecSuccess) {
                res.code = 0;
                res.security_tier = 1;
                return res;
            }
            if (dpStatus != errSecMissingEntitlement) {
                res.code = 5;
                res.error_message = dup_nsstring([NSString stringWithFormat:@"Keychain save failed (OSStatus %d).", (int)dpStatus]);
                return res;
            }
        } else if (acErr) {
            CFRelease(acErr);
        }

        // Tier 2: Unsigned / ad-hoc macOS build fallback using Login Keychain + LAContext domain state
        NSDictionary *loginAdd = @{
            (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService: kServiceLogin,
            (__bridge id)kSecAttrAccount: kAccountPassphrase,
            (__bridge id)kSecValueData: secretData,
            (__bridge id)kSecAttrAccessible: (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        };
        OSStatus loginStatus = SecItemAdd((__bridge CFDictionaryRef)loginAdd, NULL);
        if (loginStatus != errSecSuccess) {
            res.code = 5;
            res.error_message = dup_nsstring([NSString stringWithFormat:@"macOS Keychain save failed (OSStatus %d).", (int)loginStatus]);
            return res;
        }

        NSData *domainState = ctx.evaluatedPolicyDomainState;
        if (domainState && domainState.length > 0) {
            NSDictionary *domainAdd = @{
                (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
                (__bridge id)kSecAttrService: kServiceLogin,
                (__bridge id)kSecAttrAccount: kAccountDomainState,
                (__bridge id)kSecValueData: domainState,
                (__bridge id)kSecAttrAccessible: (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            };
            SecItemAdd((__bridge CFDictionaryRef)domainAdd, NULL);
        }

        res.code = 0;
        res.security_tier = 2;
        return res;
    }
}

BitnotesBiometricResult bitnotes_macos_biometric_unlock(const char *reason_utf8) {
    BitnotesBiometricResult res = {5, 0, NULL, NULL};
    @autoreleasepool {
        NSString *reason = reason_utf8
            ? [NSString stringWithUTF8String:reason_utf8]
            : @"Unlock your BitNotes wallet with Touch ID";

        // First check if a Tier 1 Data Protection Keychain item exists (without prompting yet)
        LAContext *probeCtx = [[LAContext alloc] init];
        probeCtx.interactionNotAllowed = YES;
        NSDictionary *dpProbe = @{
            (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService: kServiceDP,
            (__bridge id)kSecAttrAccount: kAccountPassphrase,
            (__bridge id)kSecUseDataProtectionKeychain: @YES,
            (__bridge id)kSecUseAuthenticationContext: probeCtx,
            (__bridge id)kSecReturnAttributes: @YES,
        };
        OSStatus probeStatus = SecItemCopyMatching((__bridge CFDictionaryRef)dpProbe, NULL);

        if (probeStatus == errSecInteractionNotAllowed || probeStatus == errSecSuccess) {
            // Tier 1 path: kernel-enforced BiometryCurrentSet via Data Protection Keychain
            LAContext *authCtx = [[LAContext alloc] init];
            int32_t laCode = 0;
            NSString *laErr = nil;
            if (!evaluate_strict_biometrics(authCtx, reason, &laCode, &laErr)) {
                res.code = laCode;
                res.error_message = dup_nsstring(laErr);
                return res;
            }

            CFTypeRef item = NULL;
            NSDictionary *dpQuery = @{
                (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
                (__bridge id)kSecAttrService: kServiceDP,
                (__bridge id)kSecAttrAccount: kAccountPassphrase,
                (__bridge id)kSecUseDataProtectionKeychain: @YES,
                (__bridge id)kSecUseAuthenticationContext: authCtx,
                (__bridge id)kSecReturnData: @YES,
            };
            OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)dpQuery, &item);
            if (status == errSecSuccess && item) {
                NSData *data = (__bridge_transfer NSData *)item;
                char *buf = (char *)malloc(data.length + 1);
                if (buf) {
                    memcpy(buf, data.bytes, data.length);
                    buf[data.length] = '\0';
                    res.code = 0;
                    res.security_tier = 1;
                    res.secret = buf;
                    return res;
                }
            }
            if (status == errSecItemNotFound || status == errSecAuthFailed) {
                delete_all_keychain_items();
                res.code = 2; // invalidated
                res.error_message = dup_nsstring(@"Touch ID enrollment changed on this Mac. Unlock with your passphrase and re-enable Touch ID.");
                return res;
            }
            if (status == errSecUserCanceled) {
                res.code = 1;
                res.error_message = dup_nsstring(@"Touch ID authentication was cancelled.");
                return res;
            }
            res.code = 5;
            res.error_message = dup_nsstring([NSString stringWithFormat:@"Keychain unlock failed (OSStatus %d).", (int)status]);
            return res;
        }

        // Tier 2 path: evaluate strict Touch ID via LAContext, verify domain state, then read Login Keychain
        LAContext *ctx = [[LAContext alloc] init];
        int32_t laCode = 0;
        NSString *laErr = nil;
        if (!evaluate_strict_biometrics(ctx, reason, &laCode, &laErr)) {
            res.code = laCode;
            res.error_message = dup_nsstring(laErr);
            return res;
        }

        // Verify Touch ID enrollment domain state has not changed since enroll
        CFTypeRef savedDomainRef = NULL;
        NSDictionary *domainQuery = @{
            (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService: kServiceLogin,
            (__bridge id)kSecAttrAccount: kAccountDomainState,
            (__bridge id)kSecReturnData: @YES,
        };
        OSStatus domainStatus = SecItemCopyMatching((__bridge CFDictionaryRef)domainQuery, &savedDomainRef);
        if (domainStatus == errSecSuccess && savedDomainRef) {
            NSData *savedDomain = (__bridge_transfer NSData *)savedDomainRef;
            NSData *currentDomain = ctx.evaluatedPolicyDomainState;
            if (!currentDomain || ![savedDomain isEqualToData:currentDomain]) {
                delete_all_keychain_items();
                res.code = 2; // invalidated
                res.error_message = dup_nsstring(@"Touch ID enrollment changed on this Mac. Unlock with your passphrase and re-enable Touch ID.");
                return res;
            }
        }

        CFTypeRef secretRef = NULL;
        NSDictionary *loginQuery = @{
            (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService: kServiceLogin,
            (__bridge id)kSecAttrAccount: kAccountPassphrase,
            (__bridge id)kSecReturnData: @YES,
        };
        OSStatus loginStatus = SecItemCopyMatching((__bridge CFDictionaryRef)loginQuery, &secretRef);
        if (loginStatus == errSecSuccess && secretRef) {
            NSData *data = (__bridge_transfer NSData *)secretRef;
            char *buf = (char *)malloc(data.length + 1);
            if (buf) {
                memcpy(buf, data.bytes, data.length);
                buf[data.length] = '\0';
                res.code = 0;
                res.security_tier = 2;
                res.secret = buf;
                return res;
            }
        }

        res.code = 2;
        res.error_message = dup_nsstring(@"Biometric credential not found. Please unlock with your passphrase and re-enable Touch ID.");
        return res;
    }
}
