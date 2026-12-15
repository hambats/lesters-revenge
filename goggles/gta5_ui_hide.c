/*
 * gta5_ui_hide.c -- Zero-Constructor, Bionic-28-Safe VOP-0 DJI Plane 5 GUI-Hide Lease.
 * Keeps dji_glasses + omc_keys (5D joystick) alive while hiding DJI's Plane 5 UI on
 * VOP 0 ONLY whenever /tmp/gta5_gui_hide.lock is exclusively locked by g3_fpv_rx.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <string.h>
#include <sys/file.h>
#include <unistd.h>

#define GTA5_GUI_HIDE_LOCK "/tmp/gta5_gui_hide.lock"
#define MAX_DISPS 4

typedef struct __attribute__((packed)) {
    uint8_t  is_enable;
    uint8_t  glb_alpha_en;
    uint8_t  pad2, pad3;
    int32_t  glb_alpha_val;
    uint8_t  blending_alg;
    int8_t   order;
    uint8_t  pada, padb;
    int32_t  hoffset;
    int32_t  voffset;
    int32_t  ypos;
} disp_blend24_t;

typedef int (*open_fn_t)(void *dev, void **out, uint8_t vop_id);
typedef int (*push_fn_t)(void *disp, int8_t plane, void *fb);
typedef int (*blend_fn_t)(void *disp, int8_t plane, void *cfg);

static open_fn_t      g_real_open;
static push_fn_t      g_real_push;
static blend_fn_t     g_real_blend;
static void *volatile g_vop0_disp;
static void *volatile g_vop1_disp;
static void *volatile g_disps[MAX_DISPS];
static volatile int   g_started;
static volatile int   g_hidden;

static int is_dji_glasses(void) {
    char b[32];
    int fd = open("/proc/self/comm", O_RDONLY);
    if (fd < 0) return 0;
    ssize_t n = read(fd, b, sizeof(b) - 1);
    close(fd);
    if (n <= 0) return 0;
    b[n] = 0;
    return strstr(b, "dji_glasses") != NULL;
}

static int is_hide_locked(void) {
    int fd = open(GTA5_GUI_HIDE_LOCK, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    int held = (flock(fd, LOCK_SH | LOCK_NB) != 0);
    if (!held) {
        (void)flock(fd, LOCK_UN);
        unlink(GTA5_GUI_HIDE_LOCK);
    }
    close(fd);
    return held;
}

static void track_disp(void *disp) {
    if (!disp || disp == g_vop1_disp) return;
    if (g_vop0_disp && disp != g_vop0_disp) return;
    for (int i = 0; i < MAX_DISPS; i++) {
        if (g_disps[i] == disp) return;
        if (g_disps[i] == NULL) {
            if (__sync_bool_compare_and_swap(&g_disps[i], NULL, disp)) return;
        }
    }
}

static void apply_plane5(void *disp, int hide) {
    if (!disp || disp == g_vop1_disp) return;
    if (g_vop0_disp && disp != g_vop0_disp) return;
    if (!g_real_blend) g_real_blend = (blend_fn_t)dlsym(RTLD_NEXT, "duss_hal_display_plane_blending_set");
    if (!g_real_blend) g_real_blend = (blend_fn_t)dlsym(RTLD_DEFAULT, "duss_hal_display_plane_blending_set");
    if (!g_real_blend) return;
    disp_blend24_t b;
    memset(&b, 0, sizeof(b));
    b.is_enable     = 1;
    b.glb_alpha_en  = (uint8_t)(hide ? 1 : 0);
    b.glb_alpha_val = hide ? 0 : 255;
    b.order         = 1;
    (void)g_real_blend(disp, 5, &b);
}

static void *hide_worker(void *arg) {
    (void)arg;
    for (;;) {
        usleep(40000);
        int want = is_hide_locked();
        if (want != g_hidden) {
            for (int i = 0; i < MAX_DISPS; i++) {
                if (g_disps[i]) apply_plane5(g_disps[i], want);
            }
            g_hidden = want;
        }
    }
    return NULL;
}

__attribute__((visibility("default")))
int duss_hal_display_open(void *dev, void **out, uint8_t vop_id) {
    if (!g_real_open) g_real_open = (open_fn_t)dlsym(RTLD_NEXT, "duss_hal_display_open");
    int r = g_real_open ? g_real_open(dev, out, vop_id) : -1;
    if (r == 0 && out && *out) {
        if (vop_id == 0) g_vop0_disp = *out;
        else if (vop_id == 1) g_vop1_disp = *out;
    }
    return r;
}

__attribute__((visibility("default")))
int duss_hal_display_push_frame(void *disp, int8_t plane, void *fb) {
    if (!g_real_push) g_real_push = (push_fn_t)dlsym(RTLD_NEXT, "duss_hal_display_push_frame");
    if (plane == 5 && disp && disp != g_vop1_disp && (!g_vop0_disp || disp == g_vop0_disp)) {
        track_disp(disp);
        if (__sync_bool_compare_and_swap(&g_started, 0, 1) && is_dji_glasses()) {
            pthread_t t;
            pthread_attr_t a;
            pthread_attr_init(&a);
            pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
            (void)pthread_create(&t, &a, hide_worker, NULL);
            pthread_attr_destroy(&a);
        }
        int want = is_hide_locked();
        if (want) {
            apply_plane5(disp, 1);
            g_hidden = 1;
        }
    }
    return g_real_push ? g_real_push(disp, plane, fb) : -1;
}
