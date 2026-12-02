// Exercise the Darwin socket's kernel-provided peer identity. The smoke protocol has one byte.
#include "peer-channel.h"
#include <fcntl.h>
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <bsm/audit.h>
#include <errno.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

bool piarc_peer_authorized(int fd, const char *hash) {
    audit_token_t token;
    socklen_t length = sizeof(token);
    uid_t uid;
    gid_t gid;
    if (strlen(hash) != 40 || strspn(hash, "0123456789abcdef") != 40 ||
        getpeereid(fd, &uid, &gid) != 0 || uid != geteuid() ||
        getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &length) != 0 ||
        length != sizeof(token)) return false;
    CFDataRef bytes = CFDataCreate(NULL, (const UInt8 *)&token, sizeof(token));
    if (!bytes) return false;
    const void *keys[] = {kSecGuestAttributeAudit}, *values[] = {bytes};
    CFDictionaryRef attributes = CFDictionaryCreate(NULL, keys, values, 1,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    CFStringRef expression = CFStringCreateWithFormat(NULL, NULL, CFSTR("cdhash H\"%s\""), hash);
    SecRequirementRef requirement = NULL;
    SecCodeRef peer = NULL;
    bool valid = attributes && expression &&
        SecRequirementCreateWithString(expression, kSecCSDefaultFlags, &requirement) == errSecSuccess &&
        SecCodeCopyGuestWithAttributes(NULL, attributes, kSecCSDefaultFlags, &peer) == errSecSuccess &&
        SecCodeCheckValidity(peer, kSecCSDefaultFlags, requirement) == errSecSuccess;
    if (peer) CFRelease(peer);
    if (requirement) CFRelease(requirement);
    if (expression) CFRelease(expression);
    if (attributes) CFRelease(attributes);
    CFRelease(bytes);
    return valid;
}

static int endpoint(const char *path, bool server) {
    struct sockaddr_un address = {.sun_family = AF_UNIX};
    if (strlcpy(address.sun_path, path, sizeof(address.sun_path)) >= sizeof(address.sun_path)) return -1;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) != 0 ||
        (server ? (bind(fd, (struct sockaddr *)&address, sizeof(address)) != 0 || listen(fd, 1) != 0)
                : connect(fd, (struct sockaddr *)&address, sizeof(address)) != 0)) {
        close(fd);
        return -1;
    }
    return fd;
}

int piarc_peer_connect(const char *path) { return endpoint(path, false); }
int piarc_peer_listen(const char *path) { return endpoint(path, true); }

#ifndef PIARC_PEER_LIBRARY
int main(int argc, char **argv) {
    if (argc != 4) return 2;
    const bool listening = strcmp(argv[1], "listen") == 0;
    if (!listening && strcmp(argv[1], "connect") != 0) return 2;
    signal(SIGPIPE, SIG_IGN);
    alarm(5);
    int fd = listening ? piarc_peer_listen(argv[2]) : piarc_peer_connect(argv[2]);
    if (fd < 0) return 3;
    if (listening) {
        puts("ready");
        fflush(stdout);
        int accepted = accept(fd, NULL, NULL);
        close(fd);
        if (accepted < 0) return 3;
        fd = accepted;
    }
    if (!piarc_peer_authorized(fd, argv[3])) {
        puts("peer_rejected");
        close(fd);
        return 4;
    }
    char byte = 0;
    const bool exchanged = listening
        ? (read(fd, &byte, 1) == 1 && byte == 'Q' && write(fd, "R", 1) == 1)
        : (write(fd, "Q", 1) == 1 && read(fd, &byte, 1) == 1 && byte == 'R');
    close(fd);
    puts(exchanged ? "round_trip" : "disconnected");
    return exchanged ? 0 : 5;
}
#endif
