// Validate the kernel's connection peer against a specific sealed macOS application.
// Built into both Rust Core and the small, independently permissioned AppKit host.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <bsm/audit.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int piarc_computer_peer(int fd, const char *expected) {
    @autoreleasepool {
        audit_token_t token;
        socklen_t len = sizeof(token);
        uid_t uid; gid_t gid;
        if (!expected || getpeereid(fd, &uid, &gid) || uid != geteuid() ||
            getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &len) || len != sizeof(token)) return 0;
        NSString *path = [[NSFileManager defaultManager] stringWithFileSystemRepresentation:expected length:strlen(expected)];
        NSURL *url = [[NSURL fileURLWithPath:path] URLByResolvingSymlinksInPath];
        SecStaticCodeRef sealed = NULL, actual = NULL;
        SecCodeRef peer = NULL;
        CFDictionaryRef signature = NULL;
        SecRequirementRef rule = NULL;
        CFURLRef actualURL = NULL;
        NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributeAudit: [NSData dataWithBytes:&token length:len]};
        BOOL valid = NO;
        if (SecStaticCodeCreateWithPath((__bridge CFURLRef)url, kSecCSDefaultFlags, &sealed) == errSecSuccess &&
            SecStaticCodeCheckValidity(sealed, kSecCSStrictValidate, NULL) == errSecSuccess &&
            SecCodeCopySigningInformation(sealed, kSecCSSigningInformation, &signature) == errSecSuccess &&
            SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, kSecCSDefaultFlags, &peer) == errSecSuccess &&
            SecCodeCopyStaticCode(peer, kSecCSDefaultFlags, &actual) == errSecSuccess &&
            SecCodeCopyPath(actual, kSecCSDefaultFlags, &actualURL) == errSecSuccess) {
            NSData *cd = ((__bridge NSDictionary *)signature)[(__bridge NSString *)kSecCodeInfoUnique];
            if (cd.length == 20 && [url.path isEqualToString:[(__bridge NSURL *)actualURL URLByResolvingSymlinksInPath].path]) {
                const unsigned char *bytes = cd.bytes;
                NSMutableString *expr = [NSMutableString stringWithString:@"cdhash H\""];
                for (NSUInteger i = 0; i < cd.length; ++i) [expr appendFormat:@"%02x", bytes[i]];
                [expr appendString:@"\""];
                valid = SecRequirementCreateWithString((__bridge CFStringRef)expr, 0, &rule) == errSecSuccess &&
                        SecCodeCheckValidity(peer, 0, rule) == errSecSuccess;
            }
        }
        if (actualURL) CFRelease(actualURL);
        if (rule) CFRelease(rule);
        if (peer) CFRelease(peer);
        if (actual) CFRelease(actual);
        if (signature) CFRelease(signature);
        if (sealed) CFRelease(sealed);
        return valid ? 1 : 0;
    }
}

// Obtain the running image's signed identifier. The caller also compares the process birth time.
int piarc_computer_signing_id(int pid, char *out, size_t size) {
    @autoreleasepool {
        SecCodeRef code = NULL; CFDictionaryRef info = NULL;
        NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributePid:@(pid)};
        BOOL valid = NO;
        if (SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, 0, &code) == errSecSuccess &&
            SecCodeCheckValidity(code, 0, NULL) == errSecSuccess &&
            SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info) == errSecSuccess) {
            NSString *identifier = ((__bridge NSDictionary *)info)[(__bridge NSString *)kSecCodeInfoIdentifier];
            valid = [identifier isKindOfClass:NSString.class] && [identifier getCString:out maxLength:size encoding:NSUTF8StringEncoding];
        }
        if (info) CFRelease(info);
        if (code) CFRelease(code);
        return valid ? 1 : 0;
    }
}
