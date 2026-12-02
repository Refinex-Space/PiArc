// Desktop permissions belong only to this independently launched app.
// Core opens the single-use listener. There is no listener or action CLI in the permission host.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Security/Security.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#include <fcntl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
int piarc_computer_peer(int, const char *);

static int connectToCore(const char *path) {
    struct sockaddr_un address = {.sun_family = AF_UNIX};
    if (!path || strlcpy(address.sun_path, path, sizeof(address.sun_path)) >= sizeof(address.sun_path)) return -1;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) || connect(fd, (struct sockaddr *)&address, sizeof(address))) {
        close(fd); return -1;
    }
    return fd;
}

int piarc_computer_pair(const char *socketPath) {
    @autoreleasepool {
        NSURL *helper = NSBundle.mainBundle.bundleURL.URLByResolvingSymlinksInPath;
        NSURL *outer = helper;
        do { outer = outer.URLByDeletingLastPathComponent; }
        while (outer.path.length > 1 && ![outer.pathExtension isEqualToString:@"app"]);
        if (![[NSBundle bundleWithURL:outer].bundleIdentifier isEqualToString:@"cn.piarc.desktop"]) return 2;
        int fd = connectToCore(socketPath);
        if (fd < 0 || !piarc_computer_peer(fd, outer.fileSystemRepresentation)) return 3;
        // Ad-hoc signatures have no common signing authority. A new control connection requires
        // a real user selection; an application copied into another bundle cannot silently pair.
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        [NSApp activateIgnoringOtherApps:YES];
        BOOL zh = [NSLocale.preferredLanguages.firstObject hasPrefix:@"zh"];
        NSOpenPanel *panel = [NSOpenPanel openPanel];
        panel.allowedContentTypes = @[UTTypeApplicationBundle];
        panel.canChooseFiles = YES; panel.canChooseDirectories = NO;
        panel.allowsMultipleSelection = NO;
        panel.directoryURL = outer.URLByDeletingLastPathComponent;
        panel.message = zh ? @"请选择你正在使用的 PiArc 应用，以连接本次电脑操控。"
                           : @"Select the PiArc application you are using to pair this control connection.";
        if ([panel runModal] != NSModalResponseOK || ![panel.URL.URLByResolvingSymlinksInPath.path isEqualToString:outer.path]
            || !piarc_computer_peer(fd, outer.fileSystemRepresentation)) { close(fd); return 4; }
        if (!AXIsProcessTrusted()) AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{(__bridge NSString *)kAXTrustedCheckOptionPrompt:@YES});
        if (!CGPreflightScreenCaptureAccess()) CGRequestScreenCaptureAccess();
        if (write(fd, "P", 1) != 1) { close(fd); return 5; }
        // Bind the SDK adapter in this very process to the authenticated channel.
        if (dup2(fd, STDIN_FILENO) < 0 || dup2(fd, STDOUT_FILENO) < 0) { close(fd); return 5; }
        close(fd);
        return 0;
    }
}
