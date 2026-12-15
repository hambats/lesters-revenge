/*
 * g3hook.c -> g3hook.so: LD_PRELOAD into dji_gfsk_agent to forward DJI FPV RC3 stick packets.
 *
 * - memcmp(last, packet, 13): gfsk_stick_fwd() calls this for every 13-byte stick packet
 *   (~195 Hz). Broadcasts every packet on abstract unix socket "\0g3stick".
 * - G3HOOK_LOG defaults to NULL (no file writes unless G3HOOK_LOG is explicitly set).
 * - Runtime only: restarting dji_gfsk_agent without LD_PRELOAD removes it.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static FILE *g_log;
static int g_log_checked;
static int g_sock = -1;
static struct sockaddr_un g_addr;
static socklen_t g_addrlen;
static uint8_t g_last[13];
static int g_have_last;
static unsigned long g_count;

static uint64_t now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000ull + (uint64_t)(t.tv_nsec / 1000000l);
}

static void init_out(void) {
    if (!g_log_checked) {
        g_log_checked = 1;
        const char *p = getenv("G3HOOK_LOG");
        if (p && p[0] && strcmp(p, "/dev/null") != 0) {
            g_log = fopen(p, "a");
            if (g_log) {
                setvbuf(g_log, NULL, _IOLBF, 0);
                fprintf(g_log, "# g3hook loaded pid %d\n", getpid());
            }
        }
    }
    if (g_sock < 0) {
        g_sock = socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
        memset(&g_addr, 0, sizeof(g_addr));
        g_addr.sun_family = AF_UNIX;
        memcpy(g_addr.sun_path, "\0g3stick", 8);
        g_addrlen = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 8);
    }
}

static void hexline(const char *tag, const uint8_t *b, size_t n) {
    if (!g_log) return;
    char buf[256];
    int k = snprintf(buf, sizeof(buf), "%llu %s", (unsigned long long)now_ms(), tag);
    for (size_t i = 0; i < n && k < (int)sizeof(buf) - 4; i++) {
        k += snprintf(buf + k, sizeof(buf) - (size_t)k, " %02x", b[i]);
    }
    fprintf(g_log, "%s\n", buf);
}

static int plain_cmp(const void *a, const void *b, size_t n) {
    const uint8_t *x = (const uint8_t *)a;
    const uint8_t *y = (const uint8_t *)b;
    for (size_t i = 0; i < n; i++) {
        if (x[i] != y[i]) return x[i] < y[i] ? -1 : 1;
    }
    return 0;
}

static void on_packet(const uint8_t *p) {
    pthread_mutex_lock(&g_mu);
    init_out();
    g_count++;
    if (g_sock >= 0) {
        (void)sendto(g_sock, p, 13, MSG_DONTWAIT, (struct sockaddr *)&g_addr, g_addrlen);
    }
    if (g_log) {
        if (!g_have_last || plain_cmp(g_last, p, 13) != 0) {
            memcpy(g_last, p, 13);
            g_have_last = 1;
            hexline("PKT", p, 13);
        }
        if (g_count % 1000 == 0) fprintf(g_log, "# %lu packets\n", g_count);
    }
    pthread_mutex_unlock(&g_mu);
}

typedef int (*memcmp_fn)(const void *, const void *, size_t);
static memcmp_fn real_memcmp;

int memcmp(const void *a, const void *b, size_t n) {
    if (!real_memcmp) real_memcmp = (memcmp_fn)dlsym(RTLD_NEXT, "memcmp");
    if (n == 13 && b) on_packet((const uint8_t *)b);
    return real_memcmp ? real_memcmp(a, b, n) : plain_cmp(a, b, n);
}
