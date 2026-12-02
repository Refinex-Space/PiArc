#include <stdbool.h>
bool piarc_peer_authorized(int fd, const char *expected_cdhash);
int piarc_peer_listen(const char *path);
int piarc_peer_connect(const char *path);
