/*
 * g3_fpv_rx.c -- Dual-Mode Stereoscopic 3D (VIC 1901 JPS) + Plane-4 2D (H.264)
 *                + 5-Way Joystick (omc_keys) + Wireless RC3 (@g3stick) Receiver.
 *
 * Keeps dji_glasses running transparently behind /tmp/gta5_gui_hide.lock so
 * omc_keys (5D stick) stays alive alongside wireless RC3 (@g3stick):
 *   - FMT "JPEG" (_JPSJPS_ 1920x1080 or 2560x720 SBS): VOP0 Plane 6 (L) + VOP1 Plane 5 (R)
 *     in true hardware VIC 1901 3D (1280x720 @ 59.91 Hz per eye, 4x NEON decoder threads).
 *   - FMT "H264": Plane 4 /dev/vdec0 1920x1080 hardware decode (~3 ms latency, 2D).
 */
#define _GNU_SOURCE
#include <arm_neon.h>
#include <arpa/inet.h>
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <math.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include <jpeglib.h>
#include <turbojpeg.h>

#include "g3hal.h"

#define W 1920
#define H 1080
#define W3 1280
#define H3 720
#define HW (W / 2)
#define BPP 4
#define PORT_ID 7
#define PORT_DSI 3
#define VIDEO_PLANE 4
#define VIC_3D 1901
#define G3_FMT_JPEG 0x4745504A /* "JPEG" */
#define G3_FMT_H264 0x34363248 /* "H264" */
#define G3_FMT_HEVC 0x43564548 /* "HEVC" */
#define GTA5_GUI_HIDE_LOCK "/tmp/gta5_gui_hide.lock"

#define NBUF3 5
#define NDEC 4
#define QCAP 4
#define JMAX (4 << 20)
#define PANEL_HZ_3D 59.912382
#define STALE_SHOWN_S 0.25

#define FIRST_CLIENT_TIMEOUT_S 90
#define RECONNECT_TIMEOUT_S 45
#define FRAME_TIMEOUT_S 15
#define BACK_HOLD_EXIT_S 2.0

#define STRIDE 2048
#define NSTRM 8
#define NFRAME 12
#define STRM_BYTES (1u << 20)
#define NHELD 32
#define SD_SIZE 0x1c8
#define SD_MEM 0x20
#define SD_W 0x30
#define SD_H 0x34
#define SD_LEN 0x40
#define SD_PTS 0x1c0
#define FD_SIZE 0x330
#define FD_MEM 0x20
#define FD_FMT 0x28
#define FD_PTS 0x30
#define FD_W 0x38
#define FD_H 0x3c
#define FD_STRIDE 0x40
#define FD_LUMA_H 0x4c
#define FD_VALID_A 0x50
#define FD_UV_STRIDE 0x5c
#define FD_UV_OFF 0x60
#define FD_UV_H 0x68
#define FD_VALID_B 0x6c
#define FD_PLANES 0xb0
#define FMT_NV12 2
#define U32(p, o) (*(uint32_t *)((uint8_t *)(p) + (o)))
#define U64(p, o) (*(uint64_t *)((uint8_t *)(p) + (o)))

static volatile sig_atomic_t g_stop;
static pthread_t g_main_thread;
static int g_hide_lock_fd = -1;
static pthread_mutex_t g_tx_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_client_fd = -1;

static void on_signal(int s) { (void)s; g_stop = 1; }

static double now_s(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec + t.tv_nsec / 1e9;
}

static uint64_t now_us(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000ull + (uint64_t)t.tv_nsec / 1000ull;
}

static void tx_send(const void *buf, size_t len) {
    pthread_mutex_lock(&g_tx_mu);
    int fd = g_client_fd;
    if (fd >= 0) {
        (void)send(fd, buf, len, MSG_DONTWAIT | MSG_NOSIGNAL);
    }
    pthread_mutex_unlock(&g_tx_mu);
}

static void tx_ack(uint64_t seq) {
    uint8_t ack[12] = {'G', '3', 'A', 'K'};
    memcpy(ack + 4, &seq, 8);
    tx_send(ack, sizeof(ack));
}

static void tx_key(uint32_t code) {
    uint8_t m[12] = {'G', '3', 'K', 'Y'};
    uint32_t down = 1;
    memcpy(m + 4, &code, 4);
    memcpy(m + 8, &down, 4);
    tx_send(m, sizeof(m));
}

static void tx_rc3(const uint8_t pkt[13]) {
    uint8_t m[20] = {'G', '3', 'R', 'C'};
    memcpy(m + 4, pkt, 13);
    tx_send(m, sizeof(m));
}

static void tx_pose(uint32_t seq, uint64_t t_us, float yaw_deg, float pitch_deg, float roll_deg, uint16_t flags) {
    uint8_t m[24] = {'G', '3', 'P', 'O'};
    int16_t yaw_c = (int16_t)lrintf(yaw_deg * 100.0f);
    int16_t pitch_c = (int16_t)lrintf(pitch_deg * 100.0f);
    int16_t roll_c = (int16_t)lrintf(roll_deg * 100.0f);
    memcpy(m + 4, &seq, 4);
    memcpy(m + 8, &t_us, 8);
    memcpy(m + 16, &yaw_c, 2);
    memcpy(m + 18, &pitch_c, 2);
    memcpy(m + 20, &roll_c, 2);
    memcpy(m + 22, &flags, 2);
    tx_send(m, sizeof(m));
}

static void acquire_hide_lock(void) {
    /* gta5_ui_hide unlinks the file whenever it finds it unlocked: retry until we
     * hold LOCK_EX on the inode that is actually at the path (else the race leaves
     * our lock on an unlinked inode and the DJI UI is never hidden). */
    for (int tries = 0; tries < 50 && g_hide_lock_fd < 0; tries++) {
        int fd = open(GTA5_GUI_HIDE_LOCK, O_CREAT | O_RDWR | O_CLOEXEC, 0666);
        if (fd >= 0) {
            struct stat fs, ps;
            if (flock(fd, LOCK_EX | LOCK_NB) == 0 && fstat(fd, &fs) == 0 &&
                stat(GTA5_GUI_HIDE_LOCK, &ps) == 0 &&
                fs.st_ino == ps.st_ino && fs.st_dev == ps.st_dev) {
                g_hide_lock_fd = fd;
                break;
            }
            close(fd);
        }
        usleep(20000);
    }
}

static void release_hide_lock(void) {
    if (g_hide_lock_fd >= 0) {
        (void)flock(g_hide_lock_fd, LOCK_UN);
        close(g_hide_lock_fd);
        g_hide_lock_fd = -1;
    }
    unlink(GTA5_GUI_HIDE_LOCK);
}

static duss_hal_device_desc_t g_devs[5] = {
    {"/dev/dji_display", duss_hal_attach_disp, duss_hal_detach_disp, 0},
    {"/dev/ion", duss_hal_attach_ion_mem, duss_hal_detach_ion_mem, 0},
    {0, 0, 0, 0},
};

/* ---------------- VOP Port / Timing / Plane Helpers ---------------- */
static int port_state(int vop, const char *name) {
    FILE *f = fopen("/proc/display/status", "r");
    if (!f) return -1;
    char line[256];
    int cur = -1, st = -1;
    while (fgets(line, sizeof line, f)) {
        int v;
        if (sscanf(line, "VOP %d", &v) == 1) cur = v;
        char *pp = strstr(line, "out port:");
        if (cur != vop || !pp) continue;
        char *n = strstr(pp, name);
        if (n) {
            const char *p = n + strlen(name);
            st = (!strncmp(p, "(on:", 4) && p[4] >= '1' && p[4] <= '9');
        }
        break;
    }
    fclose(f);
    return st;
}

static int port_wait(int vop, const char *name, int timeout_ms) {
    int n = timeout_ms / 50;
    int st = -1;
    for (int i = 0; i < n && !g_stop; i++) {
        st = port_state(vop, name);
        if (st == 1) return 1;
        usleep(50000);
    }
    return st;
}

static int apply_blend(duss_disp_instance_handle_t *inst, int8_t plane, int vop_id) {
    int8_t orders[3];
    if (vop_id == 0) { orders[0] = 2; orders[1] = 1; orders[2] = 0; }
    else { orders[0] = 0; orders[1] = 1; orders[2] = 2; }
    int rc = -1;
    for (int i = 0; i < 3; i++) {
        duss_disp_plane_blending_t b;
        memset(&b, 0, sizeof(b));
        b.is_enable = 1;
        b.glb_alpha_en = 0;
        b.glb_alpha_val = 255;
        b.order = orders[i];
        rc = duss_hal_display_plane_blending_set(inst, plane, &b);
        if (rc == 0) return 0;
    }
    return rc;
}

static int apply_blend_retry(duss_disp_instance_handle_t *inst, int8_t plane, int vop_id, int tries) {
    int rc = -1;
    for (int i = 0; i < tries; i++) {
        rc = apply_blend(inst, plane, vop_id);
        if (rc == 0) return 0;
        usleep(50000);
    }
    return rc;
}

static int apply_video_blend_retry(duss_disp_instance_handle_t *inst, int8_t plane, int tries) {
    duss_disp_plane_blending_t b;
    memset(&b, 0, sizeof(b));
    b.is_enable = 1;
    b.glb_alpha_en = 1;
    b.glb_alpha_val = 255;
    b.order = 0;
    int rc = -1;
    for (int i = 0; i < tries; i++) {
        rc = duss_hal_display_plane_blending_set(inst, plane, &b);
        if (rc == 0) return 0;
        usleep(50000);
    }
    return rc;
}

static int8_t acquire_plane_vop(duss_disp_instance_handle_t *inst, int vop_id) {
    const int8_t c0[2] = {6, 5};
    const int8_t c1[1] = {5};
    const int8_t *c = vop_id == 0 ? c0 : c1;
    int nc = vop_id == 0 ? 2 : 1;
    for (int r = 0; r < 15; r++) {
        for (int i = 0; i < nc; i++) {
            int8_t p = c[i];
            if (duss_hal_display_aquire_plane(inst, 6, &p) == 0 && p >= 0) {
                (void)apply_blend(inst, p, vop_id);
                return p;
            }
        }
        usleep(100000);
    }
    return -1;
}

/* ---------------- Hardware H.264/HEVC (Plane 4, 2D + VIC 1901 3D Crop) State ---------------- */
typedef struct __attribute__((packed)) {
    uint8_t en, _pad[3];
    int32_t hoff, voff, hsize, vsize;
} g3_disp_crop_t;

static struct {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    duss_hal_obj_handle_t disp_dev;
    duss_disp_instance_handle_t *inst;     /* VOP 0 */
    duss_disp_instance_handle_t *inst1_hw; /* VOP 1 (when v_stereo) */
    int avail, started, plane_held, plane1_held, port1_on_hw;
    int v_w, v_h, v_stride, v_codec, v_stereo;
    int (*decstrm)(void *vdec, void *req);
    int (*crop_set)(duss_disp_instance_handle_t *inst, int8_t plane, void *cfg);
    void *vdec;
    int8_t plane, plane1;
    void *strm[NSTRM], *strm_va[NSTRM], *frame[NFRAME];
    int strm_busy[NSTRM];
    void *ret_q[64];
    int ret_n;
    struct { void *fb; uint32_t order; uint64_t t_push; uint8_t pend; } held[NHELD];
    uint32_t push_order;
    int nheld, qmax;
    uint64_t gen;
    uint64_t t_sub[256];
    unsigned st_in, st_dec, st_shown, st_qdrop, st_pushfail, st_reclaim, st_err, st_hold_n, st_total;
    uint64_t st_lat_sum, st_lat_max, st_hold_sum;
    double st_bytes;
} V = {.mu = PTHREAD_MUTEX_INITIALIZER, .cv = PTHREAD_COND_INITIALIZER, .plane = VIDEO_PLANE, .plane1 = VIDEO_PLANE, .qmax = 4};

/* ---------------- 3D JPS (VIC 1901, VOP0 Plane 6 + VOP1 Plane 5) State ---------------- */
enum { BUF_FREE = 0, BUF_DECODING, BUF_READY, BUF_SHOWN };
typedef struct { uint8_t *data; uint32_t len; uint64_t seq; } job_t;

static struct {
    int ready, in_3d, fb_init_done;
    duss_disp_instance_handle_t *inst1;
    int8_t plane0, plane1;
    int plane0_held, plane1_held, port1_on;
    void *fbl[NBUF3], *fbr[NBUF3];
    uint32_t *pxl[NBUF3], *pxr[NBUF3];

    pthread_mutex_t mu;
    pthread_cond_t cv;
    job_t q[QCAP];
    int qhead, qlen;
    uint8_t *spare[QCAP + NDEC + 2];
    int nspare;
    int bstate[NBUF3];
    uint64_t bseq[NBUF3];
    int brel[NBUF3];
    uint64_t shown_order[NBUF3], pushes;
    uint64_t next_present, dropped_seq[64];
    int ndropped, eof, cb_ok;
    double push_t[NBUF3];
    unsigned st_in, st_drop, st_decfail, st_shown;
    double st_bytes, st_dec_ms;
} S3 = {.mu = PTHREAD_MUTEX_INITIALIZER, .cv = PTHREAD_COND_INITIALIZER, .plane0 = -1, .plane1 = -1};

static void set_3d_mode(int on) {
    if (!V.inst || on == S3.in_3d) return;
    if (on) {
        if (!S3.ready && !V.v_stereo) return;
        duss_disp_instance_handle_t *inst1_use = V.v_stereo ? V.inst1_hw : S3.inst1;
        for (int attempt = 0; attempt < 2 && !S3.in_3d; attempt++) {
            if (attempt > 0) {
                g3_vtiming_t t0 = {0, 0, 0};
                (void)duss_hal_display_timing_set(V.inst, &t0);
                usleep(350000);
                if (inst1_use && duss_hal_display_port_enable(inst1_use, PORT_DSI, 1) == 0) {
                    if (V.v_stereo) V.port1_on_hw = 1;
                    else S3.port1_on = 1;
                }
                (void)port_wait(1, "MIPI-DSI", 1500);
            }
            g3_vtiming_t vt = {0, 0, 0};
            if (duss_hal_display_timing_get(V.inst, &vt) == 0 && vt.res != VIC_3D) {
                vt.res = VIC_3D;
                if (duss_hal_display_timing_set(V.inst, &vt) == 0) usleep(350000);
            }
            for (int w = 0; w < 30; w++) {
                g3_vtiming_t cur = {0, 0, 0};
                if (duss_hal_display_timing_get(V.inst, &cur) == 0 && cur.res == VIC_3D &&
                    port_state(0, "DSI2DSI") == 1 && port_state(1, "MIPI-DSI") == 1) {
                    S3.in_3d = 1;
                    break;
                }
                usleep(50000);
            }
        }
        if (S3.in_3d) {
            if (V.v_stereo) {
                (void)apply_video_blend_retry(V.inst, V.plane, 12);
                if (V.inst1_hw) (void)apply_video_blend_retry(V.inst1_hw, V.plane1, 12);
                if (V.crop_set && V.v_w > 0 && V.v_h > 0) {
                    g3_disp_crop_t c0 = {.en = 1, .hoff = 0, .voff = 0, .hsize = V.v_w / 2, .vsize = V.v_h};
                    g3_disp_crop_t c1 = {.en = 1, .hoff = V.v_w / 2, .voff = 0, .hsize = V.v_w / 2, .vsize = V.v_h};
                    (void)V.crop_set(V.inst, V.plane, &c0);
                    if (V.inst1_hw) (void)V.crop_set(V.inst1_hw, V.plane1, &c1);
                }
                printf("3d: VIC 1901 active (HW %s %dx%d crop @ 59.91 Hz, VOP0 p%d / VOP1 p%d)\n",
                       V.v_codec ? "HEVC" : "H264", V.v_w, V.v_h, (int)V.plane, (int)V.plane1);
            } else {
                (void)apply_blend_retry(V.inst, S3.plane0, 0, 12);
                (void)apply_blend_retry(S3.inst1, S3.plane1, 1, 12);
                printf("3d: VIC 1901 active (1280x720 per eye @ 59.91 Hz, VOP0 p%d / VOP1 p%d)\n",
                       (int)S3.plane0, (int)S3.plane1);
            }
        } else {
            g3_vtiming_t t0 = {0, 0, 0};
            (void)duss_hal_display_timing_set(V.inst, &t0);
            usleep(250000);
            printf("3d: VIC 1901 switch failed, restored 2D\n");
        }
    } else {
        g3_vtiming_t t0 = {0, 0, 0};
        if (duss_hal_display_timing_get(V.inst, &t0) == 0 && t0.res == VIC_3D) {
            t0.res = 0;
            (void)duss_hal_display_timing_set(V.inst, &t0);
            usleep(300000);
        }
        S3.in_3d = 0;
        printf("3d: restored 2D timing (VIC 0)\n");
    }
}

static int s3_on_frame_cycle(duss_disp_instance_handle_t *inst, int8_t plane, void *fb, void *user) {
    (void)plane; (void)user;
    if (!fb) return 0;
    pthread_mutex_lock(&S3.mu);
    int bit = (inst == S3.inst1) ? 2 : 1;
    for (int i = 0; i < NBUF3; i++) {
        void *mine = (bit == 2) ? S3.fbr[i] : S3.fbl[i];
        if (mine != fb) continue;
        S3.cb_ok = 1;
        if (S3.bstate[i] == BUF_SHOWN) {
            S3.brel[i] |= bit;
            if ((S3.brel[i] & 3) == 3) S3.bstate[i] = BUF_FREE;
        }
        for (int k = 0; k < NBUF3; k++) {
            if (k != i && S3.bstate[k] == BUF_SHOWN && S3.shown_order[k] < S3.shown_order[i]) {
                S3.brel[k] |= bit;
                if ((S3.brel[k] & 3) == 3) S3.bstate[k] = BUF_FREE;
            }
        }
        pthread_cond_broadcast(&S3.cv);
        break;
    }
    pthread_mutex_unlock(&S3.mu);
    return 0;
}

static int setup_3d_once(void) {
    if (S3.ready) return 0;
    if (!S3.fb_init_done) {
        if (fb_mem_init() != 0) {
            fprintf(stderr, "3d: fb_mem_init failed\n");
            return -1;
        }
        S3.fb_init_done = 1;
    }
    S3.plane0 = acquire_plane_vop(V.inst, 0);
    if (S3.plane0 < 0) {
        fprintf(stderr, "3d: failed to acquire VOP0 plane 6/5\n");
        return -1;
    }
    S3.plane0_held = 1;
    if (duss_hal_display_open(V.disp_dev, &S3.inst1, 1) != 0 || !S3.inst1) {
        fprintf(stderr, "3d: display_open(VOP1) failed\n");
        return -1;
    }
    S3.plane1 = acquire_plane_vop(S3.inst1, 1);
    if (S3.plane1 < 0) {
        fprintf(stderr, "3d: failed to acquire VOP1 plane 5\n");
        return -1;
    }
    S3.plane1_held = 1;
    if (port_state(1, "MIPI-DSI") != 1) {
        if (duss_hal_display_port_enable(S3.inst1, PORT_DSI, 1) == 0) S3.port1_on = 1;
        (void)port_wait(1, "MIPI-DSI", 1500);
    }
    for (int i = 0; i < NBUF3; i++) {
        S3.fbl[i] = calloc(1, G3_FB_STRUCT_SIZE);
        S3.fbr[i] = calloc(1, G3_FB_STRUCT_SIZE);
        S3.pxl[i] = S3.fbl[i] ? fb_mem_alloc_with_info(0, W3, H3, G3_PIXFMT_BGRA, 0x100, 1, 0, S3.fbl[i]) : 0;
        S3.pxr[i] = S3.fbr[i] ? fb_mem_alloc_with_info(0, W3, H3, G3_PIXFMT_BGRA, 0x100, 1, 0, S3.fbr[i]) : 0;
        if (!S3.pxl[i] || !S3.pxr[i]) {
            fprintf(stderr, "3d: ION alloc #%d failed\n", i);
            return -1;
        }
        memset(S3.pxl[i], 0, (size_t)W3 * H3 * BPP);
        memset(S3.pxr[i], 0, (size_t)W3 * H3 * BPP);
    }
    (void)duss_hal_display_register_frame_cycle_callback(V.inst, S3.plane0, s3_on_frame_cycle, 0);
    (void)duss_hal_display_register_frame_cycle_callback(S3.inst1, S3.plane1, s3_on_frame_cycle, 0);
    S3.ready = 1;
    printf("3d: buffers ready (%d x %dx%d per eye)\n", NBUF3, W3, H3);
    return 0;
}

/* NEON fast-scale 960x1080 half -> 1280x720 per eye (from g3view.c) */
#define avg8(a, b) vrhaddq_u8(vreinterpretq_u8_u32(a), vreinterpretq_u8_u32(b))
#define as32(v) vreinterpretq_u32_u8(v)
static inline uint32x4_t vblend(uint32x4_t n, uint32x4_t f) { return as32(avg8(n, as32(avg8(n, f)))); }
static void eye_row(uint32_t *o, const uint32_t *nr, const uint32_t *fr) {
    uint8x8_t n0 = vreinterpret_u8_u32(vld1_dup_u32(nr)), f0 = vreinterpret_u8_u32(vld1_dup_u32(fr));
    uint32x4_t prev2 = vdupq_lane_u32(vreinterpret_u32_u8(vrhadd_u8(n0, vrhadd_u8(n0, f0))), 0);
    for (int g4 = 0; g4 < HW / 12; g4++) {
        uint32x4x3_t a = vld3q_u32(nr + 12 * g4), b = vld3q_u32(fr + 12 * g4);
        uint32x4_t c0 = vblend(a.val[0], b.val[0]), c1 = vblend(a.val[1], b.val[1]), c2 = vblend(a.val[2], b.val[2]);
        int nx = 12 * g4 + 12 < HW ? 12 * g4 + 12 : HW - 1;
        uint8x8_t nn = vreinterpret_u8_u32(vld1_dup_u32(nr + nx)), ff = vreinterpret_u8_u32(vld1_dup_u32(fr + nx));
        uint32x2_t next0 = vreinterpret_u32_u8(vrhadd_u8(nn, vrhadd_u8(nn, ff)));
        uint32x4_t cm = vextq_u32(prev2, c2, 3);
        uint32x4_t c3 = vextq_u32(c0, vcombine_u32(next0, next0), 1);
        uint32x4_t m01 = as32(avg8(c0, c1)), m12 = as32(avg8(c1, c2));
        uint32x4x4_t out;
        out.val[0] = as32(avg8(c0, as32(avg8(c0, as32(avg8(c0, cm))))));
        out.val[1] = as32(avg8(m01, as32(avg8(c1, m01))));
        out.val[2] = as32(avg8(m12, as32(avg8(c1, m12))));
        out.val[3] = as32(avg8(c2, as32(avg8(c2, as32(avg8(c2, c3))))));
        vst4q_u32(o + 16 * g4, out);
        prev2 = c2;
    }
}
static void eye_rows(uint32_t *left, uint32_t *right, int m, const uint32_t *r0, const uint32_t *r1, const uint32_t *r2) {
    for (int e = 0; e < 2; e++) {
        uint32_t *o = (e ? right : left) + (size_t)2 * m * W3;
        int x0 = e * HW;
        eye_row(o, r0 + x0, r1 + x0);
        eye_row(o + W3, r2 + x0, r1 + x0);
    }
}
static void eye_row_640_to_1280(uint32_t *dst, const uint32_t *src) {
    const int hw3 = W3 / 2;
    for (int x = 0; x < hw3; x += 4) {
        uint32x4_t c = vld1q_u32(src + x);
        uint32x4_t n = (x + 4 < hw3)
            ? vld1q_u32(src + x + 1)
            : vsetq_lane_u32(vgetq_lane_u32(c, 3), vextq_u32(c, c, 1), 3);
        uint32x4_t mid = as32(avg8(c, n));
        uint32x4x2_t pair;
        pair.val[0] = c;
        pair.val[1] = mid;
        vst2q_u32(dst + 2 * x, pair);
    }
}
static void eye_row_960_to_1280(uint32_t *o, const uint32_t *src) {
    uint32x4_t prev2 = vld1q_dup_u32(src);
    for (int g4 = 0; g4 < HW / 12; g4++) {
        uint32x4x3_t a = vld3q_u32(src + 12 * g4);
        uint32x4_t c0 = a.val[0], c1 = a.val[1], c2 = a.val[2];
        int nx = 12 * g4 + 12 < HW ? 12 * g4 + 12 : HW - 1;
        uint32x2_t next0 = vld1_dup_u32(src + nx);
        uint32x4_t cm = vextq_u32(prev2, c2, 3);
        uint32x4_t c3 = vextq_u32(c0, vcombine_u32(next0, next0), 1);
        uint32x4_t m01 = as32(avg8(c0, c1)), m12 = as32(avg8(c1, c2));
        uint32x4x4_t out;
        out.val[0] = as32(avg8(c0, as32(avg8(c0, as32(avg8(c0, cm))))));
        out.val[1] = as32(avg8(m01, as32(avg8(c1, m01))));
        out.val[2] = as32(avg8(m12, as32(avg8(c1, m12))));
        out.val[3] = as32(avg8(c2, as32(avg8(c2, as32(avg8(c2, c3))))));
        vst4q_u32(o + 16 * g4, out);
        prev2 = c2;
    }
}

typedef struct { struct jpeg_error_mgr pub; jmp_buf jb; } jerr_t;
static void jerr_exit(j_common_ptr c) { longjmp(((jerr_t *)c->err)->jb, 1); }
static void jerr_quiet(j_common_ptr c, int level) { (void)c, (void)level; }

static int decode_sbs_jpeg(const uint8_t *jpg, uint32_t n, uint32_t *left, uint32_t *right) {
    struct jpeg_decompress_struct ci;
    jerr_t je;
    ci.err = jpeg_std_error(&je.pub);
    je.pub.error_exit = jerr_exit;
    je.pub.emit_message = jerr_quiet;
    if (setjmp(je.jb)) { jpeg_destroy_decompress(&ci); return -1; }
    jpeg_create_decompress(&ci);
    jpeg_mem_src(&ci, jpg, n);
    if (jpeg_read_header(&ci, TRUE) != JPEG_HEADER_OK) { jpeg_destroy_decompress(&ci); return -1; }
    int native = (ci.image_width == W3 * 2 && ci.image_height == H3);
    int half = (ci.image_width == W && ci.image_height == H);
    int half960x720 = (ci.image_width == W && ci.image_height == H3);
    int half720 = (ci.image_width == W3 && ci.image_height == H3);
    if (!native && !half && !half960x720 && !half720) { jpeg_destroy_decompress(&ci); return -1; }
    ci.out_color_space = JCS_EXT_BGRA;
    ci.dct_method = JDCT_ISLOW;
    ci.do_fancy_upsampling = TRUE;
    jpeg_start_decompress(&ci);
    if (native) {
        uint32_t rows[8][W3 * 2];
        for (int y = 0; y < H3;) {
            JSAMPROW rp[8];
            int rem = H3 - y;
            int batch = rem < 8 ? rem : 8;
            for (int i = 0; i < batch; i++) rp[i] = (JSAMPROW)rows[i];
            JDIMENSION got = jpeg_read_scanlines(&ci, rp, (JDIMENSION)batch);
            if (!got) { jpeg_destroy_decompress(&ci); return -1; }
            for (int i = 0; i < (int)got; i++, y++) {
                memcpy(left + (size_t)y * W3, rows[i], W3 * 4);
                memcpy(right + (size_t)y * W3, rows[i] + W3, W3 * 4);
            }
        }
    } else if (half960x720) {
        uint32_t rows[8][W];
        for (int y = 0; y < H3;) {
            JSAMPROW rp[8];
            int rem = H3 - y;
            int batch = rem < 8 ? rem : 8;
            for (int i = 0; i < batch; i++) rp[i] = (JSAMPROW)rows[i];
            JDIMENSION got = jpeg_read_scanlines(&ci, rp, (JDIMENSION)batch);
            if (!got) { jpeg_destroy_decompress(&ci); return -1; }
            for (int i = 0; i < (int)got; i++, y++) {
                eye_row_960_to_1280(left + (size_t)y * W3, rows[i]);
                eye_row_960_to_1280(right + (size_t)y * W3, rows[i] + HW);
            }
        }
    } else if (half720) {
        uint32_t row[W3];
        for (int y = 0; y < H3; y++) {
            JSAMPROW rp = (JSAMPROW)row;
            if (!jpeg_read_scanlines(&ci, &rp, 1)) { jpeg_destroy_decompress(&ci); return -1; }
            eye_row_640_to_1280(left + (size_t)y * W3, row);
            eye_row_640_to_1280(right + (size_t)y * W3, row + (W3 / 2));
        }
    } else {
        uint32_t rows[3][W];
        for (int m = 0; m < H / 3; m++) {
            for (int k = 0; k < 3;) {
                JSAMPROW rp[3];
                for (int i = 0; i < 3 - k; i++) rp[i] = (JSAMPROW)rows[k + i];
                JDIMENSION got = jpeg_read_scanlines(&ci, rp, (JDIMENSION)(3 - k));
                if (!got) { jpeg_destroy_decompress(&ci); return -1; }
                k += (int)got;
            }
            eye_rows(left, right, m, rows[0], rows[1], rows[2]);
        }
    }
    jpeg_finish_decompress(&ci);
    jpeg_destroy_decompress(&ci);
    return 0;
}

static uint8_t *s3_take_spare(void) { return S3.nspare ? S3.spare[--S3.nspare] : malloc(JMAX); }
static void s3_give_spare(uint8_t *b) {
    if (S3.nspare < (int)(sizeof(S3.spare) / sizeof(S3.spare[0]))) S3.spare[S3.nspare++] = b;
    else free(b);
}
static void s3_recycle_shown(void) {
    double t = S3.cb_ok ? now_s() : 0;
    for (int i = 0; i < NBUF3; i++) {
        if (S3.bstate[i] != BUF_SHOWN) continue;
        if (!S3.cb_ok) { if (S3.pushes - S3.shown_order[i] >= 2) S3.bstate[i] = BUF_FREE; }
        else if (S3.shown_order[i] < S3.pushes && t - S3.push_t[i] > STALE_SHOWN_S) S3.bstate[i] = BUF_FREE;
    }
}
static int s3_consume_dropped(uint64_t seq) {
    for (int i = 0; i < S3.ndropped; i++)
        if (S3.dropped_seq[i] == seq) { S3.dropped_seq[i] = S3.dropped_seq[--S3.ndropped]; return 1; }
    return 0;
}

static int read_full(int fd, void *buf, size_t n) {
    uint8_t *p = (uint8_t *)buf;
    size_t got = 0;
    while (got < n && !g_stop) {
        ssize_t r = recv(fd, p + got, n - got, 0);
        if (r == 0) return 0;
        if (r < 0) { if (errno == EINTR) continue; return -1; }
        got += (size_t)r;
    }
    return got == n ? 1 : 0;
}

static void *s3_decoder_main(void *arg) {
    (void)arg;
    pthread_mutex_lock(&S3.mu);
    for (;;) {
        int b = -1;
        while (!g_stop && !S3.qlen && !S3.eof) pthread_cond_wait(&S3.cv, &S3.mu);
        if (g_stop || (S3.eof && !S3.qlen)) break;
        for (;;) {
            s3_recycle_shown();
            for (int i = 0; i < NBUF3; i++) if (S3.bstate[i] == BUF_FREE) { b = i; break; }
            if (b >= 0 || g_stop) break;
            struct timespec ts;
            clock_gettime(CLOCK_REALTIME, &ts);
            ts.tv_nsec += 20000000L;
            if (ts.tv_nsec >= 1000000000L) { ts.tv_sec++; ts.tv_nsec -= 1000000000L; }
            pthread_cond_timedwait(&S3.cv, &S3.mu, &ts);
        }
        if (g_stop) break;
        if (!S3.qlen) continue;
        job_t j = S3.q[S3.qhead];
        S3.qhead = (S3.qhead + 1) % QCAP;
        S3.qlen--;
        S3.bstate[b] = BUF_DECODING;
        S3.bseq[b] = j.seq;
        pthread_cond_broadcast(&S3.cv);
        pthread_mutex_unlock(&S3.mu);

        double t0 = now_s();
        int ok = !decode_sbs_jpeg(j.data, j.len, S3.pxl[b], S3.pxr[b]);
        double ms = (now_s() - t0) * 1000.0;

        pthread_mutex_lock(&S3.mu);
        s3_give_spare(j.data);
        if (!ok) {
            S3.st_decfail++;
            S3.bstate[b] = BUF_FREE;
            if (S3.ndropped < 64) S3.dropped_seq[S3.ndropped++] = j.seq;
        } else {
            S3.bstate[b] = BUF_READY;
            S3.st_dec_ms += ms;
        }
        pthread_cond_broadcast(&S3.cv);
    }
    pthread_mutex_unlock(&S3.mu);
    return 0;
}

typedef struct { int fd; uint8_t *first_buf; uint32_t first_len; } s3_reader_arg;

static void *s3_reader_main(void *arg) {
    s3_reader_arg *ra = (s3_reader_arg *)arg;
    uint64_t seq = 0;
    pthread_mutex_lock(&S3.mu);
    if (ra->first_buf && ra->first_len && ra->first_len <= JMAX) {
        S3.q[0] = (job_t){ra->first_buf, ra->first_len, seq++};
        S3.qlen = 1;
        S3.st_in++; S3.st_bytes += ra->first_len;
        pthread_cond_broadcast(&S3.cv);
    }
    pthread_mutex_unlock(&S3.mu);

    while (!g_stop) {
        uint8_t hdr[16];
        if (read_full(ra->fd, hdr, 16) != 1) break;
        uint32_t fmt, n;
        memcpy(&fmt, hdr + 8, 4); memcpy(&n, hdr + 12, 4);
        if (memcmp(hdr, "G3VF", 4) || fmt != G3_FMT_JPEG || n == 0 || n > JMAX) break;
        pthread_mutex_lock(&S3.mu);
        uint8_t *buf = s3_take_spare();
        pthread_mutex_unlock(&S3.mu);
        if (!buf || read_full(ra->fd, buf, n) != 1) { free(buf); break; }

        pthread_mutex_lock(&S3.mu);
        S3.st_in++; S3.st_bytes += n;
        if (S3.qlen == QCAP) {
            job_t drop = S3.q[S3.qhead];
            S3.qhead = (S3.qhead + 1) % QCAP;
            S3.qlen--;
            s3_give_spare(drop.data);
            if (S3.ndropped < 64) S3.dropped_seq[S3.ndropped++] = drop.seq;
            S3.st_drop++;
        }
        S3.q[(S3.qhead + S3.qlen) % QCAP] = (job_t){buf, n, seq++};
        S3.qlen++;
        pthread_cond_broadcast(&S3.cv);
        pthread_mutex_unlock(&S3.mu);
    }
    pthread_mutex_lock(&S3.mu);
    S3.eof = 1;
    pthread_cond_broadcast(&S3.cv);
    pthread_mutex_unlock(&S3.mu);
    return 0;
}

static void serve_jps_3d(int c, const uint8_t *first_hdr) {
    if (setup_3d_once() != 0) return;
    set_3d_mode(1);
    if (!S3.in_3d) {
        fprintf(stderr, "3d: unable to enter VIC 1901\n");
        return;
    }

    uint32_t first_n = 0;
    memcpy(&first_n, first_hdr + 12, 4);
    uint8_t *first_buf = (first_n && first_n <= JMAX) ? malloc(JMAX) : 0;
    if (first_buf && read_full(c, first_buf, first_n) != 1) { free(first_buf); return; }

    pthread_mutex_lock(&S3.mu);
    S3.qhead = S3.qlen = S3.ndropped = S3.eof = 0;
    S3.next_present = 0;
    for (int i = 0; i < NBUF3; i++) S3.bstate[i] = BUF_FREE;
    S3.st_in = S3.st_drop = S3.st_decfail = S3.st_shown = 0;
    S3.st_bytes = S3.st_dec_ms = 0;
    pthread_mutex_unlock(&S3.mu);

    pthread_mutex_lock(&g_tx_mu);
    g_client_fd = c;
    pthread_mutex_unlock(&g_tx_mu);

    s3_reader_arg ra = {c, first_buf, first_n};
    pthread_t rt, dt[NDEC];
    for (int i = 0; i < NDEC; i++) pthread_create(&dt[i], 0, s3_decoder_main, 0);
    pthread_create(&rt, 0, s3_reader_main, &ra);

    double last_log = now_s();
    pthread_mutex_lock(&S3.mu);
    for (;;) {
        while (!g_stop) {
            while (s3_consume_dropped(S3.next_present)) S3.next_present++;
            int b = -1;
            for (int i = 0; i < NBUF3; i++)
                if (S3.bstate[i] == BUF_READY && S3.bseq[i] == S3.next_present) { b = i; break; }
            if (b >= 0) {
                S3.bstate[b] = BUF_SHOWN;
                S3.brel[b] = 0;
                S3.shown_order[b] = ++S3.pushes;
                S3.push_t[b] = now_s();
                uint64_t fseq = S3.next_present++;
                pthread_mutex_unlock(&S3.mu);

                duss_hal_mem_sync(G3_FB_MEM_HANDLE(S3.fbr[b]), 0);
                duss_hal_mem_sync(G3_FB_MEM_HANDLE(S3.fbl[b]), 0);
                int r1 = duss_hal_display_push_frame(S3.inst1, S3.plane1, S3.fbr[b]);
                int r0 = duss_hal_display_push_frame(V.inst, S3.plane0, S3.fbl[b]);
                if (!r0 || !r1) tx_ack(fseq);

                pthread_mutex_lock(&S3.mu);
                if (r0) S3.brel[b] |= 1;
                if (r1) S3.brel[b] |= 2;
                if ((S3.brel[b] & 3) == 3) S3.bstate[b] = BUF_FREE;
                S3.st_shown++;
                double t = now_s();
                if (t - last_log >= 2.0) {
                    double dt_s = t - last_log;
                    printf("3d: in %.1f fps, shown %.1f fps, %.1f Mbit/s, dec %.1f ms, drop %u\n",
                           S3.st_in / dt_s, S3.st_shown / dt_s, S3.st_bytes * 8 / 1e6 / dt_s,
                           S3.st_shown ? S3.st_dec_ms / S3.st_shown : 0, S3.st_drop);
                    S3.st_in = S3.st_shown = S3.st_drop = 0;
                    S3.st_bytes = S3.st_dec_ms = 0;
                    last_log = t;
                }
                break;
            }
            if (S3.eof && !S3.qlen) {
                int busy = 0;
                for (int i = 0; i < NBUF3; i++)
                    if (S3.bstate[i] == BUF_DECODING || S3.bstate[i] == BUF_READY) { busy = 1; break; }
                if (!busy) goto done_3d;
            }
            pthread_cond_wait(&S3.cv, &S3.mu);
        }
        if (g_stop) break;
    }
done_3d:
    pthread_mutex_unlock(&S3.mu);
    pthread_mutex_lock(&g_tx_mu);
    g_client_fd = -1;
    pthread_mutex_unlock(&g_tx_mu);
    shutdown(c, SHUT_RDWR);
    pthread_join(rt, 0);
    for (int i = 0; i < NDEC; i++) pthread_join(dt[i], 0);
}

/* ---------------- Hardware H.264/HEVC (Plane 4, 2D + VIC 1901 3D Crop) ---------------- */
static int hw_probe(void) {
    void *vc = dlopen("libduml_vcodec.so", RTLD_NOW | RTLD_GLOBAL);
    void *at = vc ? dlsym(vc, "duss_hal_attach_vdec") : 0;
    void *de = vc ? dlsym(vc, "duss_hal_detach_vdec") : 0;
    V.decstrm = vc ? (int (*)(void *, void *))dlsym(vc, "duss_hal_vdec_decstrm") : 0;
    if (!at || !de || !V.decstrm) return -1;
    V.crop_set = (int (*)(duss_disp_instance_handle_t *, int8_t, void *))dlsym(RTLD_DEFAULT, "duss_hal_display_plane_crop_set");
    if (!V.crop_set) {
        void *dh = dlopen("libduml_hal.so", RTLD_NOW | RTLD_GLOBAL);
        if (dh) V.crop_set = (int (*)(duss_disp_instance_handle_t *, int8_t, void *))dlsym(dh, "duss_hal_display_plane_crop_set");
    }
    g_devs[2] = (duss_hal_device_desc_t){"/dev/ion0", duss_hal_attach_ion_mem, duss_hal_detach_ion_mem, 0};
    g_devs[3] = (duss_hal_device_desc_t){"/dev/vdec0", (duss_result_t (*)(char *, duss_hal_obj_handle_t *))at,
                                         (duss_result_t (*)(duss_hal_obj_handle_t))de, 0};
    V.avail = 1;
    return 0;
}

static void hw_queue_return(void *fb) {
    pthread_mutex_lock(&V.mu);
    if (V.ret_n < 64) V.ret_q[V.ret_n++] = fb;
    pthread_cond_broadcast(&V.cv);
    pthread_mutex_unlock(&V.mu);
}

static void *hw_return_main(void *arg) {
    (void)arg;
    for (;;) {
        pthread_mutex_lock(&V.mu);
        while (!V.ret_n && !g_stop) pthread_cond_wait(&V.cv, &V.mu);
        if (g_stop && !V.ret_n) { pthread_mutex_unlock(&V.mu); break; }
        void *fb = V.ret_q[--V.ret_n];
        pthread_mutex_unlock(&V.mu);
        void *req[2] = {fb, 0};
        (void)V.decstrm(V.vdec, req);
    }
    return 0;
}

static int hw_on_pop(duss_disp_instance_handle_t *inst, int8_t plane, void *fb, void *user) {
    (void)inst, (void)plane;
    if (!fb) return 0;
    uint8_t bit = ((uintptr_t)user == 2u) ? 2u : 1u;
    void *rel[NHELD];
    int n = 0;
    uint64_t t = now_us();
    pthread_mutex_lock(&V.mu);
    int me = -1;
    for (int i = 0; i < NHELD; i++) {
        if (V.held[i].fb == fb && (V.held[i].pend & bit)) { me = i; break; }
    }
    if (me >= 0) {
        uint32_t order = V.held[me].order;
        V.st_hold_sum += t - V.held[me].t_push;
        V.st_hold_n++;
        for (int i = 0; i < NHELD; i++) {
            if (!V.held[i].fb || !(V.held[i].pend & bit)) continue;
            if ((int32_t)(V.held[i].order - order) > 0) continue;
            V.held[i].pend &= (uint8_t)~bit;
            if (!V.held[i].pend) {
                if (i != me) V.st_reclaim++;
                rel[n++] = V.held[i].fb;
                V.held[i].fb = 0;
                V.nheld--;
            }
        }
    }
    pthread_mutex_unlock(&V.mu);
    for (int i = 0; i < n; i++) hw_queue_return(rel[i]);
    return 0;
}

static int hw_cb_strm_empty(void *user, void *desc) {
    (void)user;
    pthread_mutex_lock(&V.mu);
    for (int i = 0; i < NSTRM; i++) if (V.strm[i] == desc) V.strm_busy[i] = 0;
    pthread_cond_broadcast(&V.cv);
    pthread_mutex_unlock(&V.mu);
    return 0;
}
static int hw_cb_frame_start(void *user, void *desc) { (void)user, (void)desc; return 0; }
static int hw_cb_frame_full(void *user, void *desc) {
    (void)user;
    if (g_stop) return 0;
    if (!U32(desc, FD_VALID_A) || !U32(desc, FD_VALID_B)) { hw_queue_return(desc); return 0; }
    uint64_t pts = U64(desc, FD_PTS), t = now_us();
    int slot = -1, mine;
    uint8_t full_mask = V.v_stereo ? 3u : 1u;
    pthread_mutex_lock(&V.mu);
    mine = (pts >> 48) == (V.gen & 0xffff);
    if (!V.st_total++)
        fprintf(stderr, "first picture: fmt %u, %ux%u, stride %u, stereo=%d\n",
                U32(desc, FD_FMT), U32(desc, FD_W), U32(desc, FD_H), U32(desc, FD_STRIDE), V.v_stereo);
    V.st_dec++;
    if (mine) { uint64_t lat = t - V.t_sub[pts & 255]; V.st_lat_sum += lat; if (lat > V.st_lat_max) V.st_lat_max = lat; }
    if (V.nheld < V.qmax) for (int i = 0; i < NHELD; i++) if (!V.held[i].fb) { slot = i; break; }
    if (slot >= 0) {
        V.held[slot].fb = desc;
        V.held[slot].order = V.push_order++;
        V.held[slot].t_push = t;
        V.held[slot].pend = full_mask;
        V.nheld++;
    } else {
        V.st_qdrop++;
    }
    pthread_mutex_unlock(&V.mu);

    uint8_t fail = 0;
    if (slot >= 0) {
        if (V.v_stereo) {
            if (!V.inst1_hw || duss_hal_display_push_frame(V.inst1_hw, V.plane1, desc)) fail |= 2u;
            if (duss_hal_display_push_frame(V.inst, V.plane, desc)) fail |= 1u;
        } else {
            if (duss_hal_display_push_frame(V.inst, V.plane, desc)) fail |= 1u;
        }
    }

    int need_ret = (slot < 0);
    pthread_mutex_lock(&V.mu);
    if (slot >= 0) {
        if (V.held[slot].fb == desc) {
            V.held[slot].pend &= (uint8_t)~fail;
            if (!V.held[slot].pend) {
                V.held[slot].fb = 0;
                V.nheld--;
                need_ret = 1;
            }
        }
        if (fail == full_mask) V.st_pushfail++;
        else { V.st_shown++; if (mine) tx_ack(pts & 0xffffffffffffull); }
    }
    pthread_mutex_unlock(&V.mu);
    if (need_ret) hw_queue_return(desc);
    return 0;
}
static int hw_cb_error(void *user, void *desc, uint32_t ev) { (void)user, (void)desc, (void)ev; return 0; }

static int hw_start_ex(int codec, int w, int h, int stereo) {
    if (V.started) {
        if (V.v_codec == codec && V.v_w == w && V.v_h == h && V.v_stereo == stereo) return 0;
        fprintf(stderr, "vdec already started (%dx%d stereo=%d), cannot switch to %dx%d stereo=%d\n",
                V.v_w, V.v_h, V.v_stereo, w, h, stereo);
        return -1;
    }
    if (!V.avail) return -1;
    if (stereo && !V.crop_set) {
        fprintf(stderr, "3d hw: duss_hal_display_plane_crop_set missing\n");
        return -1;
    }
    if (stereo) set_3d_mode(0);

    V.v_codec = codec;
    V.v_w = w;
    V.v_h = h;
    V.v_stereo = stereo;

    V.plane = VIDEO_PLANE;
    if (duss_hal_display_aquire_plane(V.inst, 6, &V.plane)) return -1;
    V.plane_held = 1;
    duss_disp_plane_blending_t blend;
    memset(&blend, 0, sizeof(blend));
    blend.is_enable = 1; blend.glb_alpha_en = 1; blend.glb_alpha_val = 255; blend.order = 0;
    if (duss_hal_display_plane_blending_set(V.inst, V.plane, &blend)) return -1;
    if (duss_hal_display_register_frame_cycle_callback(V.inst, V.plane, hw_on_pop, (void *)1)) return -1;

    if (stereo) {
        if (duss_hal_display_open(V.disp_dev, &V.inst1_hw, 1) || !V.inst1_hw) {
            fprintf(stderr, "3d hw: display_open(VOP1) failed\n");
            return -1;
        }
        if (port_state(1, "MIPI-DSI") != 1) {
            if (duss_hal_display_port_enable(V.inst1_hw, PORT_DSI, 1) == 0) V.port1_on_hw = 1;
            (void)port_wait(1, "MIPI-DSI", 1500);
        }
        V.plane1 = VIDEO_PLANE;
        if (duss_hal_display_aquire_plane(V.inst1_hw, 6, &V.plane1)) {
            fprintf(stderr, "3d hw: acquire VOP1 plane 4 failed\n");
            return -1;
        }
        V.plane1_held = 1;
        if (duss_hal_display_plane_blending_set(V.inst1_hw, V.plane1, &blend)) return -1;
        if (duss_hal_display_register_frame_cycle_callback(V.inst1_hw, V.plane1, hw_on_pop, (void *)2)) return -1;

        g3_disp_crop_t c0 = {.en = 1, .hoff = 0, .voff = 0, .hsize = w / 2, .vsize = h};
        g3_disp_crop_t c1 = {.en = 1, .hoff = w / 2, .voff = 0, .hsize = w / 2, .vsize = h};
        int r0 = V.crop_set(V.inst, V.plane, &c0);
        int r1 = V.crop_set(V.inst1_hw, V.plane1, &c1);
        printf("3d hw: crop vop0=%d vop1=%d (%dx%d per eye)\n", r0, r1, w / 2, h);
        if (r0 != 0 || r1 != 0) return -1;

        set_3d_mode(1);
        if (!S3.in_3d) {
            fprintf(stderr, "3d hw: failed to enter VIC 1901\n");
            return -1;
        }
    }

    int w16 = (w + 15) & ~15;
    int h16 = (h + 15) & ~15;
    int stride = (w16 + 255) & ~255;
    V.v_stride = stride;

    uint64_t zero = 0; duss_hal_obj_handle_t ion = 0, vdec = 0;
    if (duss_hal_device_open("/dev/ion0", &zero, &ion) || duss_hal_device_start(ion, &zero)) return -1;
    struct __attribute__((packed)) { uint32_t codec, one; void *se, *fs, *ff, *er, *u[4]; uint8_t pad[8]; } oc;
    memset(&oc, 0, sizeof(oc)); oc.codec = (uint32_t)codec; oc.one = 1;
    oc.se = (void *)hw_cb_strm_empty; oc.fs = (void *)hw_cb_frame_start;
    oc.ff = (void *)hw_cb_frame_full; oc.er = (void *)hw_cb_error;
    if (duss_hal_device_open("/dev/vdec0", &oc, &vdec)) return -1;
    V.vdec = vdec;

    long page = sysconf(_SC_PAGESIZE);
    uint32_t fsize = (uint32_t)(((size_t)stride * (size_t)h16 * 3u / 2u + (size_t)page + (size_t)page - 1u) / (size_t)page * (size_t)page);
    for (int i = 0; i < NSTRM; i++) {
        V.strm[i] = calloc(1, SD_SIZE);
        duss_hal_mem_handle_t *mem = (duss_hal_mem_handle_t *)((uint8_t *)V.strm[i] + SD_MEM);
        if (duss_hal_mem_alloc(ion, mem, STRM_BYTES, 0x80, 0, 0) || duss_hal_mem_map(*mem, &V.strm_va[i]) || !V.strm_va[i]) return -1;
        U32(V.strm[i], SD_W) = (uint32_t)w; U32(V.strm[i], SD_H) = (uint32_t)h;
    }
    for (int i = 0; i < NFRAME; i++) {
        void *f = V.frame[i] = calloc(1, FD_SIZE), *va = 0;
        duss_hal_mem_handle_t *mem = (duss_hal_mem_handle_t *)((uint8_t *)f + FD_MEM);
        if (duss_hal_mem_alloc(ion, mem, fsize, 0x80, 0, 0) || duss_hal_mem_map(*mem, &va) || !va) return -1;
        U32(f, FD_FMT) = FMT_NV12; U32(f, FD_W) = (uint32_t)w; U32(f, FD_H) = (uint32_t)h;
        U32(f, FD_STRIDE) = (uint32_t)stride; U32(f, FD_LUMA_H) = (uint32_t)h;
        U32(f, FD_UV_STRIDE) = (uint32_t)stride; U32(f, FD_UV_OFF) = (uint32_t)(h * stride);
        U32(f, FD_UV_H) = (uint32_t)(h / 2); U32(f, FD_PLANES) = 2;
    }
    static struct { void **frames, **strms; uint32_t nframes, nstrm; } pool;
    pool.frames = V.frame; pool.strms = V.strm; pool.nframes = NFRAME; pool.nstrm = NSTRM;
    struct __attribute__((packed)) { uint64_t z0, z1; void *pool; uint32_t sw, sh, sa, f24; uint8_t nr, pad[3]; uint32_t v2c; } sc;
    memset(&sc, 0, sizeof(sc)); sc.pool = &pool; sc.sa = 256; sc.nr = 1;
    if (duss_hal_device_start(vdec, &sc)) return -1;
    V.started = 1;
    for (int i = 0; i < NFRAME; i++) { void *req[2] = {V.frame[i], 0}; if (V.decstrm(V.vdec, req)) return -1; }
    pthread_t rt;
    if (pthread_create(&rt, 0, hw_return_main, 0)) return -1;
    pthread_detach(rt);
    return 0;
}

static void serve_h264(int c, const uint8_t *first_hdr) {
    uint16_t fw = 0, fh = 0; uint32_t ffmt = 0;
    memcpy(&fw, first_hdr + 4, 2); memcpy(&fh, first_hdr + 6, 2); memcpy(&ffmt, first_hdr + 8, 4);
    int codec = (ffmt == G3_FMT_HEVC) ? 1 : 0;
    int stereo = (fw == W3 * 2 && fh == H3) ? 1 : 0;
    if (!stereo && (fw != W || fh != H)) {
        fprintf(stderr, "hw client refused: unsupported size %ux%u\n", fw, fh);
        return;
    }
    if (hw_start_ex(codec, fw, fh, stereo)) { fprintf(stderr, "HW video client refused (%s %ux%u stereo=%d)\n", codec ? "HEVC" : "H264", fw, fh, stereo); return; }
    uint8_t hdr[16]; memcpy(hdr, first_hdr, 16);
    pthread_mutex_lock(&V.mu);
    V.gen++; uint64_t gen = V.gen & 0xffff, seq = 0;
    V.st_in = V.st_dec = V.st_shown = 0; V.st_lat_sum = V.st_lat_max = 0; V.st_bytes = 0;
    pthread_mutex_unlock(&V.mu);
    pthread_mutex_lock(&g_tx_mu); g_client_fd = c; pthread_mutex_unlock(&g_tx_mu);

    double last = now_s();
    for (;;) {
        uint16_t w, h; uint32_t fmt, n;
        memcpy(&w, hdr + 4, 2); memcpy(&h, hdr + 6, 2); memcpy(&fmt, hdr + 8, 4); memcpy(&n, hdr + 12, 4);
        if (memcmp(hdr, "G3VF", 4) || w != fw || h != fh || fmt != ffmt || n == 0 || n > STRM_BYTES) break;
        struct timespec dl; clock_gettime(CLOCK_REALTIME, &dl); dl.tv_sec += 2;
        int idx = -1;
        pthread_mutex_lock(&V.mu);
        while (!g_stop) {
            for (int i = 0; i < NSTRM; i++) if (!V.strm_busy[i]) { idx = i; break; }
            if (idx >= 0 || pthread_cond_timedwait(&V.cv, &V.mu, &dl)) break;
        }
        if (idx >= 0) V.strm_busy[idx] = 1;
        pthread_mutex_unlock(&V.mu);
        if (idx < 0 || read_full(c, V.strm_va[idx], n) != 1) {
            if (idx >= 0) { pthread_mutex_lock(&V.mu); V.strm_busy[idx] = 0; pthread_mutex_unlock(&V.mu); }
            break;
        }
        U32(V.strm[idx], SD_LEN) = n; U64(V.strm[idx], SD_PTS) = (gen << 48) | seq;
        pthread_mutex_lock(&V.mu); V.t_sub[seq & 255] = now_us(); V.st_in++; V.st_bytes += n; pthread_mutex_unlock(&V.mu);
        seq++;
        void *req[2] = {0, V.strm[idx]};
        if (V.decstrm(V.vdec, req)) {
            pthread_mutex_lock(&V.mu); V.strm_busy[idx] = 0; pthread_mutex_unlock(&V.mu); break;
        }
        double t = now_s();
        if (t - last >= 2.0) {
            double dt = t - last;
            pthread_mutex_lock(&V.mu);
            printf("%s(%s): in %.1f fps, shown %.1f fps, %.1f Mbit/s\n",
                   codec ? "hevc" : "h264", stereo ? "3d" : "2d",
                   V.st_in / dt, V.st_shown / dt, V.st_bytes * 8 / 1e6 / dt);
            V.st_in = V.st_shown = 0; V.st_bytes = 0;
            pthread_mutex_unlock(&V.mu);
            last = t;
        }
        if (g_stop || read_full(c, hdr, 16) != 1) break;
    }
    pthread_mutex_lock(&g_tx_mu); g_client_fd = -1; pthread_mutex_unlock(&g_tx_mu);
}

/* ---------------- 5-Way Joystick + Wireless RC3 Threads ---------------- */
static void *keys_main(void *arg) {
    (void)arg;
    int fds[4], n = 0;
    for (int i = 0; i < 16 && n < 4; i++) {
        char path[32], name[64] = "";
        snprintf(path, sizeof(path), "/dev/input/event%d", i);
        int fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK);
        if (fd < 0) continue;
        if (ioctl(fd, EVIOCGNAME(sizeof(name) - 1), name) < 0 ||
            (strcmp(name, "gpio_keys") && strcmp(name, "omc_keys"))) { close(fd); continue; }
        if (ioctl(fd, EVIOCGRAB, 1)) { close(fd); continue; }
        printf("keys: grabbed %s (%s)\n", path, name);
        fds[n++] = fd;
    }
    double back_down = 0;
    while (!g_stop && n) {
        struct pollfd pf[4];
        for (int i = 0; i < n; i++) pf[i] = (struct pollfd){fds[i], POLLIN, 0};
        poll(pf, n, 100);
        for (int i = 0; i < n; i++) {
            struct input_event ev;
            while (read(fds[i], &ev, sizeof(ev)) == (ssize_t)sizeof(ev)) {
                if (ev.type != EV_KEY) continue;
                if (ev.code == KEY_BACK) {
                    if (ev.value == 1 && !back_down) back_down = now_s();
                    else if (ev.value == 0 && back_down > 0) {
                        double held = now_s() - back_down; back_down = 0;
                        if (held < BACK_HOLD_EXIT_S) tx_key(KEY_BACK);
                    }
                } else if (ev.value == 1) {
                    /* DJI Goggles 3 omc_keys hardware 5-way joystick reports both axes mirrored 180 deg:
                     * physical UP -> KEY_DOWN (108), DOWN -> KEY_UP (103), LEFT -> KEY_RIGHT (106), RIGHT -> KEY_LEFT (105).
                     * Un-mirror at the hardware boundary so all UI menus receive natural directional codes. */
                    uint32_t out_code = (uint32_t)ev.code;
                    if (ev.code == KEY_UP) out_code = KEY_DOWN;
                    else if (ev.code == KEY_DOWN) out_code = KEY_UP;
                    else if (ev.code == KEY_LEFT) out_code = KEY_RIGHT;
                    else if (ev.code == KEY_RIGHT) out_code = KEY_LEFT;
                    tx_key(out_code);
                }
            }
        }
        if (back_down > 0 && now_s() - back_down >= BACK_HOLD_EXIT_S) {
            printf("keys: Back held %.1f s, exiting to DJI UI\n", BACK_HOLD_EXIT_S);
            g_stop = 1; pthread_kill(g_main_thread, SIGTERM); break;
        }
    }
    for (int i = 0; i < n; i++) close(fds[i]);
    return 0;
}

static void *rc3_main(void *arg) {
    (void)arg;
    int fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return 0;
    struct sockaddr_un addr; memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX; memcpy(addr.sun_path, "\0g3stick", 8);
    socklen_t alen = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 8);
    if (bind(fd, (struct sockaddr *)&addr, alen) != 0) { close(fd); return 0; }
    printf("rc3: listening on @g3stick\n");
    struct timeval tv = {0, 200000};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    uint8_t b[64];
    while (!g_stop) { ssize_t n = recv(fd, b, sizeof(b), 0); if (n == 13) tx_rc3(b); }
    close(fd);
    return 0;
}

static float wrap_deg180(float a) {
    while (a > 180.0f) a -= 360.0f;
    while (a < -180.0f) a += 360.0f;
    return a;
}

static int find_latest_gfly(char *out, size_t out_sz) {
    DIR *root = opendir("/blackbox");
    if (!root) return -1;
    time_t best_mt = 0;
    char best[256] = "";
    struct dirent *de;
    while ((de = readdir(root)) != NULL) {
        if (strncmp(de->d_name, "flight", 6) != 0) continue;
        char dirp[256];
        if (snprintf(dirp, sizeof(dirp), "/blackbox/%s/gls_flyctrl", de->d_name) >= (int)sizeof(dirp)) continue;
        DIR *sub = opendir(dirp);
        if (!sub) continue;
        struct dirent *fe;
        while ((fe = readdir(sub)) != NULL) {
            if (strncmp(fe->d_name, "GFLY-", 5) != 0) continue;
            size_t fl = strlen(fe->d_name);
            if (fl < 9 || strcmp(fe->d_name + fl - 4, ".DAT") != 0) continue;
            char fp[256];
            if (snprintf(fp, sizeof(fp), "%s/%s", dirp, fe->d_name) >= (int)sizeof(fp)) continue;
            struct stat st;
            if (stat(fp, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 0) {
                if (st.st_mtime > best_mt || (st.st_mtime == best_mt && strcmp(fp, best) > 0)) {
                    best_mt = st.st_mtime;
                    snprintf(best, sizeof(best), "%s", fp);
                }
            }
        }
        closedir(sub);
    }
    closedir(root);
    if (!best[0]) return -1;
    snprintf(out, out_sz, "%s", best);
    return 0;
}

static void *imu_main(void *arg) {
    (void)arg;
    int fd = -1;
    char cur_path[256] = "";
    uint8_t buf[16384];
    size_t len = 0;
    uint64_t last_data = 0, last_scan = 0, last_tx = 0;
    uint32_t seq = 0;
    int have_ref = 0;
    float ref_y = 0.0f, ref_p = 0.0f, ref_r = 0.0f;
    float latest_y = 0.0f, latest_p = 0.0f, latest_r = 0.0f;

    while (!g_stop) {
        uint64_t t_now = now_us();
        if (fd < 0 || (t_now - last_data >= 150000ull && t_now - last_scan >= 1000000ull)) {
            char cand[256];
            last_scan = t_now;
            if (find_latest_gfly(cand, sizeof(cand)) == 0 && (fd < 0 || strcmp(cand, cur_path) != 0)) {
                int nfd = open(cand, O_RDONLY | O_CLOEXEC);
                if (nfd >= 0) {
                    off_t sz = lseek(nfd, 0, SEEK_END);
                    lseek(nfd, sz > 4096 ? sz - 4096 : 0, SEEK_SET);
                    if (fd >= 0) close(fd);
                    fd = nfd;
                    snprintf(cur_path, sizeof(cur_path), "%s", cand);
                    len = 0;
                    last_data = t_now;
                    printf("imu: tailing %s\n", cur_path);
                }
            }
        }
        if (fd >= 0) {
            int got_pose = 0;
            for (int iter = 0; iter < 8 && !g_stop; iter++) {
                if (len >= sizeof(buf)) len = 0;
                ssize_t nr = read(fd, buf + len, sizeof(buf) - len);
                if (nr <= 0) break;
                len += (size_t)nr;
                size_t pos = 0;
                while (pos + 12 <= len) {
                    if (buf[pos] != 0x55) { pos++; continue; }
                    size_t plen = (size_t)buf[pos + 1] | (((size_t)(buf[pos + 2] & 0x03u)) << 8);
                    if (plen < 12 || plen > 512) { pos++; continue; }
                    if (pos + plen > len) break;
                    if (pos + plen < len && buf[pos + plen] != 0x55) { pos++; continue; }
                    uint16_t rtype = (uint16_t)(buf[pos + 4] | ((uint16_t)buf[pos + 5] << 8));
                    uint8_t xk = buf[pos + 6];
                    size_t pay = plen - 12;
                    if ((rtype == 19021u && pay == 88) || (rtype == 33305u && pay == 105)) {
                        uint8_t dec[105];
                        for (size_t i = 0; i < pay; i++) dec[i] = buf[pos + 10 + i] ^ xk;
                        size_t qoff = (rtype == 19021u) ? 54u : 3u;
                        float q0, q1, q2, q3, y, p, r;
                        memcpy(&q0, dec + qoff, 4); memcpy(&q1, dec + qoff + 4, 4);
                        memcpy(&q2, dec + qoff + 8, 4); memcpy(&q3, dec + qoff + 12, 4);
                        memcpy(&y, dec + qoff + 16, 4); memcpy(&p, dec + qoff + 20, 4); memcpy(&r, dec + qoff + 24, 4);
                        float qn2 = q0 * q0 + q1 * q1 + q2 * q2 + q3 * q3;
                        if (isfinite(qn2) && qn2 > 0.95f && qn2 < 1.05f &&
                            isfinite(y) && isfinite(p) && isfinite(r) &&
                            fabsf(y) <= 360.0f && fabsf(p) <= 360.0f && fabsf(r) <= 360.0f) {
                            latest_y = y; latest_p = p; latest_r = r;
                            got_pose = 1;
                        }
                    }
                    pos += plen;
                }
                if (pos > 0 && pos < len) { memmove(buf, buf + pos, len - pos); len -= pos; }
                else if (pos >= len) len = 0;
            }
            if (got_pose) {
                last_data = now_us();
                if (!have_ref) { ref_y = latest_y; ref_p = latest_p; ref_r = latest_r; have_ref = 1; }
                if (last_data - last_tx >= 15000ull) {
                    float ry = wrap_deg180(latest_y - ref_y);
                    float rp = wrap_deg180(latest_p - ref_p);
                    float rr = wrap_deg180(latest_r - ref_r);
                    tx_pose(++seq, last_data, ry, rp, rr, 1u);
                    last_tx = last_data;
                }
            }
        }
        usleep(fd >= 0 ? 5000 : 50000);
    }
    if (fd >= 0) close(fd);
    return 0;
}

static int reset_2d(void) {
    uint64_t zero = 0;
    duss_hal_obj_handle_t dev = 0;
    duss_disp_instance_handle_t *inst = 0;
    if (duss_hal_initialize(g_devs) || duss_hal_device_open("/dev/dji_display", &zero, &dev)) return 1;
    if (!duss_hal_display_open(dev, &inst, 0) && inst) {
        g3_vtiming_t t = {0, 0, 0};
        if (!duss_hal_display_timing_get(inst, &t) && t.res == VIC_3D) {
            t.res = 0;
            (void)duss_hal_display_timing_set(inst, &t);
            usleep(300000);
        }
        duss_hal_display_close(dev, &inst);
    }
    duss_hal_device_close(dev);
    return 0;
}

static int run_selftest(void) {
    int n_omc = 0, n_gpio = 0;
    for (int i = 0; i < 16; i++) {
        char path[32], name[64] = "";
        snprintf(path, sizeof(path), "/dev/input/event%d", i);
        int fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK);
        if (fd < 0) continue;
        if (ioctl(fd, EVIOCGNAME(sizeof(name) - 1), name) >= 0) {
            if (!strcmp(name, "omc_keys")) n_omc++;
            if (!strcmp(name, "gpio_keys")) n_gpio++;
        }
        close(fd);
    }
    (void)hw_probe();
    tjhandle tj = tj3Init(TJINIT_DECOMPRESS);
    printf("SELFTEST: omc_keys=%d gpio_keys=%d vcodec_avail=%d tj=%d blend_sz=%zu\n",
           n_omc, n_gpio, V.avail, tj ? 1 : 0, sizeof(duss_disp_plane_blending_t));
    if (tj) tj3Destroy(tj);
    printf("G3_FPV_RX_SELFTEST_OK\n");
    return 0;
}

int main(int argc, char **argv) {
    g_main_thread = pthread_self();
    struct sigaction sa = {0}; sa.sa_handler = on_signal;
    sigaction(SIGINT, &sa, 0); sigaction(SIGTERM, &sa, 0); sigaction(SIGHUP, &sa, 0);
    signal(SIGPIPE, SIG_IGN);
    setvbuf(stdout, 0, _IOLBF, 0);

    if (argc >= 2 && !strcmp(argv[1], "--selftest")) return run_selftest();
    if (argc >= 2 && !strcmp(argv[1], "--reset")) return reset_2d();

    int port = 5820;
    for (int i = 1; i + 1 < argc; i++) if (!strcmp(argv[i], "--listen")) port = atoi(argv[i + 1]);
    (void)hw_probe();

    uint64_t zero = 0;
    if (duss_hal_initialize(g_devs) || duss_hal_device_open("/dev/dji_display", &zero, &V.disp_dev) ||
        duss_hal_display_open(V.disp_dev, &V.inst, 0) || duss_hal_display_port_enable(V.inst, PORT_ID, 1)) {
        fprintf(stderr, "FAIL: display HAL init\n");
        return 1;
    }

    acquire_hide_lock();

    int ls = socket(AF_INET, SOCK_STREAM, 0), one = 1;
    setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    struct sockaddr_in a = {0};
    a.sin_family = AF_INET; a.sin_port = htons((uint16_t)port); a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(ls, (struct sockaddr *)&a, sizeof(a)) || listen(ls, 1)) {
        perror("bind/listen"); release_hide_lock(); return 1;
    }
    printf("listening on 127.0.0.1:%d (VIC 1901 HW H264/HEVC + JPS 3D + 200Hz IMU)\n", port);

    pthread_t kt, rt, it;
    int has_kt = !pthread_create(&kt, 0, keys_main, 0);
    int has_rt = !pthread_create(&rt, 0, rc3_main, 0);
    int has_it = !pthread_create(&it, 0, imu_main, 0);

    int wait_s = FIRST_CLIENT_TIMEOUT_S;
    while (!g_stop) {
        struct timeval tv = {wait_s, 0};
        setsockopt(ls, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        int c = accept(ls, 0, 0);
        if (c < 0) {
            if (g_stop) break;
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) printf("no client for %d s, exiting cleanly\n", wait_s);
            break;
        }
        wait_s = RECONNECT_TIMEOUT_S;
        int rcv = 8 << 20, nodelay = 1;
        setsockopt(c, SOL_SOCKET, SO_RCVBUF, &rcv, sizeof(rcv));
        setsockopt(c, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
        struct timeval ftv = {FRAME_TIMEOUT_S, 0};
        setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, &ftv, sizeof(ftv));
        printf("client connected\n");
        uint8_t hdr[16];
        if (read_full(c, hdr, 16) == 1) {
            uint32_t fmt = 0;
            memcpy(&fmt, hdr + 8, 4);
            if (fmt == G3_FMT_JPEG) serve_jps_3d(c, hdr);
            else if (fmt == G3_FMT_H264 || fmt == G3_FMT_HEVC) serve_h264(c, hdr);
            else fprintf(stderr, "unknown fmt %#x\n", fmt);
        }
        close(c);
        printf("client gone\n");
    }

    g_stop = 1;
    close(ls);
    if (has_kt) pthread_join(kt, 0);
    if (has_rt) pthread_join(rt, 0);
    if (has_it) pthread_join(it, 0);
    if (V.v_stereo && V.crop_set) {
        g3_disp_crop_t coff = {0, {0, 0, 0}, 0, 0, 0, 0};
        if (V.plane_held && V.inst) (void)V.crop_set(V.inst, V.plane, &coff);
        if (V.plane1_held && V.inst1_hw) (void)V.crop_set(V.inst1_hw, V.plane1, &coff);
    }
    if (S3.in_3d) set_3d_mode(0);
    release_hide_lock();
    if (V.plane_held && V.inst) { duss_hal_display_release_plane(V.inst, V.plane); V.plane_held = 0; }
    if (V.plane1_held && V.inst1_hw) {
        if (V.port1_on_hw) duss_hal_display_port_enable(V.inst1_hw, PORT_DSI, 0);
        duss_hal_display_release_plane(V.inst1_hw, V.plane1);
        duss_hal_display_close(V.disp_dev, &V.inst1_hw);
    }
    if (S3.plane1_held && S3.inst1) {
        if (S3.port1_on) duss_hal_display_port_enable(S3.inst1, PORT_DSI, 0);
        duss_hal_display_release_plane(S3.inst1, S3.plane1);
        duss_hal_display_close(V.disp_dev, &S3.inst1);
    }
    if (S3.plane0_held && V.inst) { duss_hal_display_release_plane(V.inst, S3.plane0); S3.plane0_held = 0; }
    if (V.started) { fflush(0); _exit(0); }
    if (V.inst) duss_hal_display_close(V.disp_dev, &V.inst);
    if (V.disp_dev) duss_hal_device_close(V.disp_dev);
    return 0;
}
