// One GTK main loop owns every offscreen WebKit view in this helper.
#define _GNU_SOURCE
#include <webkit2/webkit2.h>
#include <glib-unix.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <dlfcn.h>
#include <math.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

#define MAX_SIDE 4096
#define MAX_PIXELS (8 * 1024 * 1024)
#define MAX_COMMAND (64 * 1024 * 1024)
#define MAX_MESSAGE (64 * 1024)
#define FRAME_INTERVAL_MS 32
#define APP_FRAME_MS 8
#define APP_WORLD "trame"

static const char policy[] =
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; "
    "style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; "
    "connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";
static FILE *output;
static GHashTable *pages;
static JSCContext *json;
static WebKitWebContext *context;
static WebKitSettings *settings;
// an empty view that keeps the shared content process alive between previews
static WebKitWebView *keeper;
// warm views of removed previews: a reused view keeps WebKit's font caches, a new one loses them
static GPtrArray *spares;
#define MAX_SPARES 3
#define SPARE_TARGET 2
#define SPARE_DELAY_MS 400
static int last_width, last_height;
static guint spare_timer;
// --app: loopback plugin pages (e.g. JupyterLab) with network access and full input
static gboolean app_mode;
// TRAME_DESKTOP_TRACE_PERF: timing lines on stderr, on the host's wall clock
static gboolean perf;

static void perf_mark(const char *format, ...) G_GNUC_PRINTF(1, 2);
static void perf_mark(const char *format, ...) {
    if (!perf)
        return;
    va_list args;
    va_start(args, format);
    g_autofree char *line = g_strdup_vprintf(format, args);
    va_end(args);
    // integer fields: GTK sets the locale, which may use a decimal comma
    gint64 us = g_get_real_time();
    fprintf(stderr, "trame_perf t=%" G_GINT64_FORMAT ".%03d %s\n", us / 1000, (int)(us % 1000), line);
}

// Runs in its own world: reports the cursor, copies to the host clipboard, pastes the host's.
static const char app_script[] =
    "(()=>{const h=webkit.messageHandlers;let last='';"
    "addEventListener('mousemove',e=>{const t=e.target instanceof Element?e.target:document.body;"
    "let c=getComputedStyle(t).cursor;"
    "if(c==='auto')c=t.isContentEditable||t.closest('input,textarea')?'text':'default';"
    "if(c!==last)h.cursor.postMessage(last=c)},{capture:true,passive:true});"
    "const copy=e=>{const s=e.clipboardData?.getData('text/plain')||String(getSelection());if(s)h.clipboard.postMessage(s)};"
    "addEventListener('copy',copy);addEventListener('cut',copy);"
    "addEventListener('paste',e=>{const s=globalThis.trameHostClipboard;globalThis.trameHostClipboard=undefined;"
    "if(typeof s!=='string'||!e.isTrusted)return;e.preventDefault();e.stopImmediatePropagation();"
    "const d=new DataTransfer();d.setData('text/plain',s);"
    "if(e.target.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true,composed:true})))"
    "document.execCommand('insertText',false,s)},true)})();";
// Offscreen captures freeze a blinking caret in whichever phase they catch.
static const char app_style[] = ".cm-cursorLayer{animation:none!important}";

// An offscreen window can't own PRIMARY: Wayland refuses it and WebKit then collapses the drag selection.
gboolean gtk_clipboard_set_with_data(GtkClipboard *clipboard, const GtkTargetEntry *targets, guint n_targets,
                                     GtkClipboardGetFunc get, GtkClipboardClearFunc clear, gpointer data) {
    static gboolean (*real)(GtkClipboard *, const GtkTargetEntry *, guint, GtkClipboardGetFunc,
                            GtkClipboardClearFunc, gpointer);
    if (!real)
        real = (gboolean(*)(GtkClipboard *, const GtkTargetEntry *, guint, GtkClipboardGetFunc,
                            GtkClipboardClearFunc, gpointer))dlsym(RTLD_NEXT, "gtk_clipboard_set_with_data");
    if (!real || gtk_clipboard_get_selection(clipboard) == GDK_SELECTION_PRIMARY)
        return FALSE;
    return real(clipboard, targets, n_targets, get, clear, data);
}

typedef struct {
    guint64 id;
    GtkWidget *window;
    WebKitWebView *view;
    int width, height, capture_width, capture_height, reported_height;
    guint timer, deadline;
    gboolean initial, ready, dirty, capturing, stopped;
    // 1 while a removed view loads its blank document, 2 once that is committed
    int parking;
    // app pages: a loopback plugin page, captured from the offscreen window on damage
    gboolean app, full;
    double scale;
    char *scope;
    GdkRectangle damage;
    gint64 last_frame, input_time;
    guint64 input_seq, damage_seq;
    guint buttons;
} Page;

static void packet(const char *header, const void *pixels, size_t size) {
    size_t len = strlen(header);
    guint32 prefix = GUINT32_TO_LE((guint32)len);
    if (fwrite(&prefix, 1, sizeof(prefix), output) != sizeof(prefix) ||
        fwrite(header, 1, len, output) != len ||
        (size && fwrite(pixels, 1, size, output) != size) || fflush(output) != 0)
        _exit(1);
}

static void text_event(Page *page, const char *event, const char *quoted_message) {
    g_autofree char *header = g_strdup_printf(
        "{\"id\":%" G_GUINT64_FORMAT ",\"event\":\"%s\",\"message\":%s}", page->id, event, quoted_message);
    packet(header, NULL, 0);
}

static void string_event(Page *page, const char *event, const char *field, const char *text) {
    g_autoptr(JSCValue) value = jsc_value_new_string(json, text);
    g_autofree char *quoted = jsc_value_to_json(value, 0);
    if (!quoted || strlen(quoted) > MAX_MESSAGE)
        return;
    g_autofree char *header = g_strdup_printf(
        "{\"id\":%" G_GUINT64_FORMAT ",\"event\":\"%s\",\"%s\":%s}", page->id, event, field, quoted);
    packet(header, NULL, 0);
}

static void fail(Page *page, const char *quoted_reason) {
    if (!page->stopped) {
        page->stopped = TRUE;
        text_event(page, "error", quoted_reason);
    }
}

static void schedule(Page *page);

// WebKit snapshots in device pixels, at the primary monitor's scale on Wayland even offscreen.
static gboolean shows_viewport(const Page *page, int width, int height) {
    if (page->capture_width != page->width || page->capture_height != page->height || width < page->width ||
        height < page->height)
        return FALSE;
    // Each device side may round by one pixel.
    gint64 skew = (gint64)width * page->height - (gint64)height * page->width;
    return ABS(skew) <= (gint64)page->width + page->height;
}

// Keeps device pixels within the frame limits, else scales to the viewport, which load checked.
static cairo_surface_t *fit_frame(cairo_surface_t *snapshot, const Page *page) {
    int width = cairo_image_surface_get_width(snapshot);
    int height = cairo_image_surface_get_height(snapshot);
    if (width <= MAX_SIDE && height <= MAX_SIDE && (gint64)width * height <= MAX_PIXELS)
        return cairo_surface_reference(snapshot);
    cairo_surface_t *frame = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, page->width, page->height);
    cairo_t *cr = cairo_create(frame);
    cairo_scale(cr, (double)page->width / width, (double)page->height / height);
    cairo_set_source_surface(cr, snapshot, 0, 0);
    cairo_pattern_set_filter(cairo_get_source(cr), CAIRO_FILTER_GOOD);
    cairo_set_operator(cr, CAIRO_OPERATOR_SOURCE);
    cairo_paint(cr);
    cairo_destroy(cr);
    return frame;
}

static void send_frame(Page *page, cairo_surface_t *frame) {
    cairo_format_t format = cairo_image_surface_get_format(frame);
    if (format != CAIRO_FORMAT_ARGB32 && format != CAIRO_FORMAT_RGB24) {
        fail(page, "\"Unsupported WebKit snapshot pixel format\"");
        return;
    }
    int width = cairo_image_surface_get_width(frame);
    int height = cairo_image_surface_get_height(frame);
    guint32 *bgra = g_new(guint32, (gsize)width * height);
    cairo_surface_flush(frame);
    const guint8 *data = cairo_image_surface_get_data(frame);
    int stride = cairo_image_surface_get_stride(frame);
    for (int y = 0; y < height; y++) {
        const guint32 *row = (const guint32 *)(data + y * stride);
        for (int x = 0; x < width; x++) {
            guint32 argb = row[x];
            if (format == CAIRO_FORMAT_RGB24)
                argb |= 0xff000000;
            bgra[y * width + x] = GUINT32_TO_LE(argb);
        }
    }
    g_autofree char *header = g_strdup_printf(
        "{\"id\":%" G_GUINT64_FORMAT ",\"event\":\"frame\",\"width\":%d,\"height\":%d}",
        page->id, width, height);
    packet(header, bgra, (gsize)width * height * 4);
    g_free(bgra);
    perf_mark("helper_frame_sent token=%" G_GUINT64_FORMAT " size=%dx%d", page->id, width, height);
    if (page->deadline) {
        g_source_remove(page->deadline);
        page->deadline = 0;
    }
}

static void snapshot_done(GObject *view, GAsyncResult *result, gpointer unused) {
    (void)unused;
    Page *page = g_object_get_data(view, "page");
    g_autoptr(GError) error = NULL;
    cairo_surface_t *snapshot = webkit_web_view_get_snapshot_finish(WEBKIT_WEB_VIEW(view), result, &error);
    page->capturing = FALSE;
    if (page->stopped)
        goto out;
    if (!snapshot || cairo_surface_status(snapshot) != CAIRO_STATUS_SUCCESS ||
        cairo_surface_get_type(snapshot) != CAIRO_SURFACE_TYPE_IMAGE) {
        fail(page, "\"Could not capture WebKit snapshot\"");
        goto out;
    }

    int width = cairo_image_surface_get_width(snapshot);
    int height = cairo_image_surface_get_height(snapshot);
    perf_mark("helper_snapshot_done token=%" G_GUINT64_FORMAT " size=%dx%d", page->id, width, height);
    if (shows_viewport(page, width, height)) {
        cairo_surface_t *frame = fit_frame(snapshot, page);
        if (cairo_surface_status(frame) == CAIRO_STATUS_SUCCESS)
            send_frame(page, frame);
        else
            fail(page, "\"Could not scale WebKit snapshot\"");
        cairo_surface_destroy(frame);
    } else {
        page->dirty = TRUE;
    }
    if (page->dirty)
        schedule(page);
out:
    if (snapshot)
        cairo_surface_destroy(snapshot);
}

static gboolean capture(gpointer data) {
    Page *page = data;
    page->timer = 0;
    if (!page->stopped) {
        page->dirty = FALSE;
        page->capturing = TRUE;
        page->capture_width = page->width;
        page->capture_height = page->height;
        perf_mark("helper_snapshot token=%" G_GUINT64_FORMAT " size=%dx%d", page->id, page->width, page->height);
        webkit_web_view_get_snapshot(page->view, WEBKIT_SNAPSHOT_REGION_VISIBLE, WEBKIT_SNAPSHOT_OPTIONS_NONE,
                                     NULL, snapshot_done, NULL);
    }
    return G_SOURCE_REMOVE;
}

static void schedule(Page *page) {
    page->dirty = TRUE;
    // a page's first snapshot is taken at once
    if (!page->stopped && page->ready && !page->capturing && !page->timer)
        page->timer = g_timeout_add(page->capture_width ? FRAME_INTERVAL_MS : 0, capture, page);
}

static gboolean timeout_page(gpointer data) {
    Page *page = data;
    page->deadline = 0;
    fail(page, "\"WebKit timed out waiting for rendered content\"");
    return G_SOURCE_REMOVE;
}

static void on_message(WebKitUserContentManager *manager, WebKitJavascriptResult *result, gpointer view) {
    Page *page = g_object_get_data(view, "page");
    if (page->stopped)
        return;
    const char *name = g_quark_to_string(g_signal_get_invocation_hint(manager)->detail);
    JSCValue *value = webkit_javascript_result_get_js_value(result);
    if (g_str_equal(name, "dirty")) {
        if (!page->ready)
            perf_mark("helper_ready token=%" G_GUINT64_FORMAT, page->id);
        page->ready = TRUE;
        schedule(page);
    } else if (g_str_equal(name, "height") && jsc_value_is_number(value)) {
        double height = jsc_value_to_double(value);
        if (!isfinite(height) || height < 0)
            return;
        int bounded = (int)CLAMP(height, 1, MAX_SIDE);
        perf_mark("helper_height token=%" G_GUINT64_FORMAT " height=%d", page->id, bounded);
        if (bounded != page->reported_height) {
            page->reported_height = bounded;
            g_autofree char *header = g_strdup_printf("{\"id\":%" G_GUINT64_FORMAT
                ",\"event\":\"height\",\"height\":%d}", page->id, page->reported_height);
            packet(header, NULL, 0);
        }
    } else if (g_str_equal(name, "clipboard") && page->app && jsc_value_is_string(value)) {
        g_autofree char *text = jsc_value_to_string(value);
        if (strlen(text) <= MAX_MESSAGE)
            string_event(page, "clipboard", "text", text);
    } else if (g_str_equal(name, "cursor") && page->app && jsc_value_is_string(value)) {
        g_autofree char *cursor = jsc_value_to_string(value);
        if (strlen(cursor) <= 256)
            string_event(page, "cursor", "cursor", cursor);
    } else if ((g_str_equal(name, "message") || g_str_equal(name, "error")) && jsc_value_is_string(value)) {
        g_autofree char *quoted = jsc_value_to_json(value, 0);
        if (quoted && strlen(quoted) <= MAX_MESSAGE) {
            if (g_str_equal(name, "error"))
                fail(page, quoted);
            else
                text_event(page, "message", quoted);
        }
    }
}

static gboolean decide(WebKitWebView *view, WebKitPolicyDecision *decision, WebKitPolicyDecisionType type,
                       Page *page) {
    (void)view;
    gboolean allow = FALSE;
    if (type == WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION && page->initial) {
        WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(
            WEBKIT_NAVIGATION_POLICY_DECISION(decision));
        const char *uri = webkit_uri_request_get_uri(webkit_navigation_action_get_request(action));
        allow = g_strcmp0(uri, "about:blank") == 0;
        page->initial = FALSE;
    } else if (type == WEBKIT_POLICY_DECISION_TYPE_RESPONSE) {
        WebKitURIRequest *request = webkit_response_policy_decision_get_request(WEBKIT_RESPONSE_POLICY_DECISION(decision));
        const char *uri = webkit_uri_request_get_uri(request);
        allow = g_strcmp0(uri, "about:blank") == 0 || g_str_has_prefix(uri, "data:");
    }
    if (allow)
        webkit_policy_decision_use(decision);
    else
        webkit_policy_decision_ignore(decision);
    return TRUE;
}

static gboolean deny_permission(WebKitWebView *view, WebKitPermissionRequest *request, gpointer unused) {
    (void)view; (void)unused;
    webkit_permission_request_deny(request);
    return TRUE;
}

static void deny_download(WebKitWebContext *ctx, WebKitDownload *download, gpointer unused) {
    (void)ctx; (void)unused;
    webkit_download_cancel(download);
}

static void load_changed(WebKitWebView *view, WebKitLoadEvent event, Page *page) {
    (void)view;
    if (event == WEBKIT_LOAD_COMMITTED) {
        page->initial = FALSE;
        if (page->parking)
            page->parking = 2;
        perf_mark("helper_committed token=%" G_GUINT64_FORMAT, page->id);
    }
    if (event == WEBKIT_LOAD_FINISHED)
        perf_mark("helper_loaded token=%" G_GUINT64_FORMAT, page->id);
    if (event == WEBKIT_LOAD_FINISHED && page->parking == 2) {
        page->parking = 0;
        perf_mark("helper_spare_ready token=%" G_GUINT64_FORMAT, page->id);
        return;
    }
    if (event == WEBKIT_LOAD_FINISHED && !page->parking && page->ready)
        schedule(page);
}

static void terminated(WebKitWebView *view, WebKitWebProcessTerminationReason reason, Page *page) {
    (void)view; (void)reason;
    fail(page, "\"WebKit content process stopped\"");
}

static void resize_page(Page *page, int width, int height) {
    page->width = width;
    page->height = height;
    gtk_widget_set_size_request(GTK_WIDGET(page->view), width, height);
    gtk_window_resize(GTK_WINDOW(page->window), width, height);
    schedule(page);
}

static void free_page(gpointer data) {
    Page *page = data;
    g_free(page->scope);
    g_free(page);
}

static void remove_page(gpointer data) {
    Page *page = data;
    page->stopped = TRUE;
    if (page->timer) {
        g_source_remove(page->timer);
        page->timer = 0;
    }
    if (page->deadline) {
        g_source_remove(page->deadline);
        page->deadline = 0;
    }
    // an in-flight snapshot still holds the page, and app pages are never pooled
    if (!app_mode && !page->app && !page->capturing && page->view && spares->len < MAX_SPARES) {
        // blank first: a spare is reusable once its old document is gone, so its late messages cannot reach the next
        page->initial = TRUE;
        page->parking = 1;
        webkit_web_view_load_html(page->view, "", NULL);
        g_ptr_array_add(spares, page);
        return;
    }
    gtk_widget_destroy(page->window);
}

static void destroy_page(Page *page) {
    gtk_widget_destroy(page->window);
}

static Page *make_page(guint64 id, int width, int height) {
    GHashTableIter iter;
    gpointer other;
    g_hash_table_iter_init(&iter, pages);
    WebKitWebView *related = keeper ? keeper
                           : g_hash_table_iter_next(&iter, NULL, &other) ? ((Page *)other)->view : NULL;
    g_autoptr(WebKitUserContentManager) manager = webkit_user_content_manager_new();
    Page *page = g_new0(Page, 1);
    page->id = id;
    page->initial = TRUE;
    page->window = gtk_offscreen_window_new();
    page->view = g_object_new(WEBKIT_TYPE_WEB_VIEW, related ? "related-view" : "web-context",
                              related ? G_OBJECT(related) : G_OBJECT(context),
                              "settings", settings, "user-content-manager", manager,
                              "default-content-security-policy", policy, NULL);
    g_object_set_data_full(G_OBJECT(page->view), "page", page, free_page);
    g_signal_connect_object(manager, "script-message-received", G_CALLBACK(on_message), page->view, 0);
    const char *names[] = {"dirty", "height", "message", "error"};
    for (guint i = 0; i < G_N_ELEMENTS(names); i++)
        webkit_user_content_manager_register_script_message_handler(manager, names[i]);
    g_signal_connect(page->view, "decide-policy", G_CALLBACK(decide), page);
    g_signal_connect(page->view, "load-changed", G_CALLBACK(load_changed), page);
    g_signal_connect(page->view, "web-process-terminated", G_CALLBACK(terminated), page);
    g_signal_connect(page->view, "permission-request", G_CALLBACK(deny_permission), NULL);
    const char *suppressed[] = {"script-dialog", "print", "authenticate", "run-file-chooser",
                               "run-color-chooser", "show-option-menu", "show-notification", "context-menu"};
    for (guint i = 0; i < G_N_ELEMENTS(suppressed); i++)
        g_signal_connect(page->view, suppressed[i], G_CALLBACK(gtk_true), NULL);
    gtk_container_add(GTK_CONTAINER(page->window), GTK_WIDGET(page->view));
    resize_page(page, width, height);
    gtk_widget_show_all(page->window);
    return page;
}

// A blank view made ahead of time, so the next preview does not pay for creating one.
static gboolean top_up_spares(gpointer data) {
    (void)data;
    int width = last_width, height = last_height;
    if (!app_mode && width > 0 && spares->len < SPARE_TARGET) {
        Page *page = make_page(0, width, height);
        page->parking = 1;
        webkit_web_view_load_html(page->view, "", NULL);
        g_ptr_array_add(spares, page);
        if (spares->len < SPARE_TARGET)
            return G_SOURCE_CONTINUE;
    }
    spare_timer = 0;
    return G_SOURCE_REMOVE;
}

static void load_page(guint64 id, const char *html, int width, int height) {
    last_width = width;
    last_height = height;
    if (!spare_timer && !app_mode && spares->len < SPARE_TARGET)
        spare_timer = g_timeout_add(SPARE_DELAY_MS, top_up_spares, NULL);
    perf_mark("helper_load token=%" G_GUINT64_FORMAT " html=%zu size=%dx%d spare=%u", id, strlen(html), width, height,
              spares->len);
    guint warm = 0;
    for (guint i = spares->len; i && !warm; i--)
        if (!((Page *)g_ptr_array_index(spares, i - 1))->parking)
            warm = i;
    if (warm) {
        // a warm view: same window, view and handlers, a fresh document
        Page *page = g_ptr_array_steal_index(spares, warm - 1);
        page->id = id;
        page->initial = TRUE;
        page->ready = page->dirty = page->capturing = page->stopped = FALSE;
        page->capture_width = page->capture_height = page->reported_height = 0;
        page->input_seq = page->damage_seq = 0;
        g_hash_table_replace(pages, &page->id, page);
        resize_page(page, width, height);
        page->deadline = g_timeout_add_seconds(15, timeout_page, page);
        webkit_web_view_load_html(page->view, html, NULL);
        return;
    }
    Page *page = make_page(id, width, height);
    g_hash_table_replace(pages, &page->id, page);
    page->deadline = g_timeout_add_seconds(15, timeout_page, page);
    webkit_web_view_load_html(page->view, html, NULL);
}

static int number(JSCValue *object, const char *name) {
    g_autoptr(JSCValue) value = jsc_value_object_get_property(object, name);
    double n = jsc_value_is_number(value) ? jsc_value_to_double(value) : -1;
    return n >= 0 && n <= MAX_SIDE ? (int)n : -1;
}

static guint key_symbol(const char *key) {
    static const struct { const char *name; guint symbol; } names[] = {
        {"ArrowLeft", GDK_KEY_Left}, {"ArrowRight", GDK_KEY_Right},
        {"ArrowUp", GDK_KEY_Up}, {"ArrowDown", GDK_KEY_Down},
        {"Backspace", GDK_KEY_BackSpace}, {"Delete", GDK_KEY_Delete},
        {"Home", GDK_KEY_Home}, {"End", GDK_KEY_End},
        {"Enter", GDK_KEY_Return}, {"Escape", GDK_KEY_Escape}
    };
    for (guint i = 0; i < G_N_ELEMENTS(names); i++)
        if (g_str_equal(names[i].name, key))
            return names[i].symbol;
    if (g_utf8_strlen(key, -1) != 1 || !g_unichar_isprint(g_utf8_get_char(key)))
        return 0;
    return gdk_unicode_to_keyval(g_utf8_get_char(key));
}

static void key_event(Page *page, JSCValue *cmd) {
    g_autoptr(JSCValue) value = jsc_value_object_get_property(cmd, "key");
    if (!jsc_value_is_string(value))
        return;
    g_autofree char *key = jsc_value_to_string(value);
    guint symbol = key_symbol(key);
    GtkWidget *widget = GTK_WIDGET(page->view);
    GdkWindow *window = gtk_widget_get_window(widget);
    if (!symbol || !window)
        return;
    GdkDisplay *display = gtk_widget_get_display(widget);
    g_autoptr(JSCValue) shift = jsc_value_object_get_property(cmd, "shift");
    GdkEvent *event = gdk_event_new(GDK_KEY_PRESS);
    event->key.window = g_object_ref(window);
    event->key.keyval = symbol;
    event->key.state = jsc_value_is_boolean(shift) && jsc_value_to_boolean(shift) ? GDK_SHIFT_MASK : 0;
    GdkKeymapKey *keys;
    int count;
    if (gdk_keymap_get_entries_for_keyval(gdk_keymap_get_for_display(display), symbol, &keys, &count)) {
        event->key.hardware_keycode = keys[0].keycode;
        event->key.group = keys[0].group;
        g_free(keys);
    }
    gdk_event_set_device(event, gdk_seat_get_keyboard(gdk_display_get_default_seat(display)));
    gtk_widget_event(widget, event);
    event->key.type = GDK_KEY_RELEASE;
    gtk_widget_event(widget, event);
    gdk_event_free(event);
    schedule(page);
}

// App pages

static gboolean capture_app(gpointer data);

static void schedule_app(Page *page) {
    if (page->stopped || page->timer)
        return;
    gint64 wait = page->last_frame + APP_FRAME_MS * 1000 - g_get_monotonic_time();
    page->timer = wait > 0 ? g_timeout_add(MAX(1, wait / 1000), capture_app, page)
                           : g_idle_add_full(GDK_PRIORITY_REDRAW + 10, capture_app, page, NULL);
}

// Sends the damaged part of the offscreen window, or all of it after a resize.
static gboolean capture_app(gpointer data) {
    Page *page = data;
    page->timer = 0;
    cairo_surface_t *surface = gtk_offscreen_window_get_surface(GTK_OFFSCREEN_WINDOW(page->window));
    int width = gtk_widget_get_allocated_width(page->window);
    int height = gtk_widget_get_allocated_height(page->window);
    if (page->stopped || !surface || width <= 0 || height <= 0)
        return G_SOURCE_REMOVE;
    if (width > MAX_SIDE || height > MAX_SIDE || (gint64)width * height > MAX_PIXELS) {
        fail(page, "\"WebKit viewport exceeds its size limit\"");
        return G_SOURCE_REMOVE;
    }
    GdkRectangle bounds = {0, 0, width, height}, rect = bounds;
    gboolean full = page->full || page->capture_width != width || page->capture_height != height;
    if (!full && !gdk_rectangle_intersect(&page->damage, &bounds, &rect)) {
        page->damage = (GdkRectangle){0};
        return G_SOURCE_REMOVE;
    }
    cairo_surface_flush(surface);
    cairo_rectangle_int_t area = {rect.x, rect.y, rect.width, rect.height};
    cairo_surface_t *image = cairo_surface_map_to_image(surface, &area);
    cairo_format_t format = cairo_image_surface_get_format(image);
    if (cairo_surface_status(image) != CAIRO_STATUS_SUCCESS ||
        (format != CAIRO_FORMAT_ARGB32 && format != CAIRO_FORMAT_RGB24)) {
        cairo_surface_unmap_image(surface, image);
        fail(page, "\"Could not read the WebKit window\"");
        return G_SOURCE_REMOVE;
    }
    const guint8 *pixels = cairo_image_surface_get_data(image);
    int stride = cairo_image_surface_get_stride(image);
    guint32 *bgra = g_new(guint32, (gsize)rect.width * rect.height);
    for (int y = 0; y < rect.height; y++) {
        const guint32 *row = (const guint32 *)(pixels + y * stride);
        for (int x = 0; x < rect.width; x++)
            bgra[y * rect.width + x] = GUINT32_TO_LE(format == CAIRO_FORMAT_RGB24 ? row[x] | 0xff000000 : row[x]);
    }
    cairo_surface_unmap_image(surface, image);
    gint64 now = g_get_monotonic_time();
    g_autofree char *header = g_strdup_printf(
        "{\"id\":%" G_GUINT64_FORMAT ",\"event\":\"frame\",\"width\":%d,\"height\":%d,\"x\":%d,\"y\":%d,"
        "\"w\":%d,\"h\":%d,\"seq\":%" G_GUINT64_FORMAT ",\"input_us\":%" G_GINT64_FORMAT "}",
        page->id, width, height, rect.x, rect.y, rect.width, rect.height, page->damage_seq,
        page->damage_seq ? now - page->input_time : 0);
    packet(header, bgra, (gsize)rect.width * rect.height * 4);
    g_free(bgra);
    page->capture_width = width;
    page->capture_height = height;
    page->damage = (GdkRectangle){0};
    page->damage_seq = 0;
    page->full = FALSE;
    page->last_frame = now;
    if (page->deadline) {
        g_source_remove(page->deadline);
        page->deadline = 0;
    }
    return G_SOURCE_REMOVE;
}

static gboolean on_damage(GtkWidget *window, GdkEventExpose *event, Page *page) {
    (void)window;
    if (page->damage.width <= 0 || page->damage.height <= 0)
        page->damage = event->area;
    else
        gdk_rectangle_union(&page->damage, &event->area, &page->damage);
    // the first repaint after an input answers it
    if (page->input_seq && !page->damage_seq)
        page->damage_seq = page->input_seq;
    page->input_seq = 0;
    schedule_app(page);
    return FALSE;
}

static gboolean in_scope(const Page *page, const char *uri) {
    return g_str_has_prefix(uri, page->scope) || g_str_has_prefix(uri, "about:") ||
           g_str_has_prefix(uri, "data:") || g_str_has_prefix(uri, "blob:");
}

static gboolean decide_app(WebKitWebView *view, WebKitPolicyDecision *decision, WebKitPolicyDecisionType type,
                           Page *page) {
    (void)view;
    if (type == WEBKIT_POLICY_DECISION_TYPE_RESPONSE) {
        // no downloads
        if (webkit_response_policy_decision_is_mime_type_supported(WEBKIT_RESPONSE_POLICY_DECISION(decision)))
            webkit_policy_decision_use(decision);
        else
            webkit_policy_decision_ignore(decision);
        return TRUE;
    }
    WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(
        WEBKIT_NAVIGATION_POLICY_DECISION(decision));
    const char *uri = webkit_uri_request_get_uri(webkit_navigation_action_get_request(action));
    if (type == WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION && in_scope(page, uri)) {
        webkit_policy_decision_use(decision);
        return TRUE;
    }
    // other links open in the system browser, as from an iframe
    if (webkit_navigation_action_is_user_gesture(action) &&
        (g_str_has_prefix(uri, "http://") || g_str_has_prefix(uri, "https://")))
        string_event(page, "open", "url", uri);
    webkit_policy_decision_ignore(decision);
    return TRUE;
}

static void uri_changed(WebKitWebView *view, GParamSpec *spec, Page *page) {
    (void)spec;
    const char *uri = webkit_web_view_get_uri(view);
    if (uri && !page->stopped)
        string_event(page, "location", "url", uri);
}

// Renders at device pixels: the view is `scale` times larger and zoomed to match.
static void resize_app(Page *page, int width, int height, double scale) {
    scale = CLAMP(scale, 1, 4);
    while (scale > 1 && ((double)width * scale > MAX_SIDE || (double)height * scale > MAX_SIDE ||
                         (double)width * height * scale * scale > MAX_PIXELS))
        scale = MAX(1, scale - 0.25);
    page->scale = scale;
    page->width = width;
    page->height = height;
    page->full = TRUE;
    int device_width = (int)(width * scale), device_height = (int)(height * scale);
    webkit_web_view_set_zoom_level(page->view, page->scale);
    gtk_widget_set_size_request(GTK_WIDGET(page->view), device_width, device_height);
    gtk_window_resize(GTK_WINDOW(page->window), device_width, device_height);
    schedule_app(page);
}

static void load_app(guint64 id, const char *url, const char *scope, int width, int height, double scale,
                     gboolean dark) {
    GHashTableIter iter;
    gpointer other;
    g_hash_table_iter_init(&iter, pages);
    WebKitWebView *related = g_hash_table_iter_next(&iter, NULL, &other) ? ((Page *)other)->view : NULL;
    g_autoptr(WebKitUserContentManager) manager = webkit_user_content_manager_new();
    g_autoptr(WebKitUserScript) script = webkit_user_script_new_for_world(
        app_script, WEBKIT_USER_CONTENT_INJECT_TOP_FRAME, WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, APP_WORLD,
        NULL, NULL);
    g_autoptr(WebKitUserStyleSheet) style = webkit_user_style_sheet_new(
        app_style, WEBKIT_USER_CONTENT_INJECT_TOP_FRAME, WEBKIT_USER_STYLE_LEVEL_USER, NULL, NULL);
    webkit_user_content_manager_add_script(manager, script);
    webkit_user_content_manager_add_style_sheet(manager, style);
    webkit_user_content_manager_register_script_message_handler_in_world(manager, "cursor", APP_WORLD);
    webkit_user_content_manager_register_script_message_handler_in_world(manager, "clipboard", APP_WORLD);
    Page *page = g_new0(Page, 1);
    page->id = id;
    page->app = TRUE;
    page->scope = g_strdup(scope);
    page->window = gtk_offscreen_window_new();
    page->view = g_object_new(WEBKIT_TYPE_WEB_VIEW, related ? "related-view" : "web-context",
                              related ? G_OBJECT(related) : G_OBJECT(context),
                              "settings", settings, "user-content-manager", manager, NULL);
    g_object_set_data_full(G_OBJECT(page->view), "page", page, free_page);
    g_signal_connect_object(manager, "script-message-received", G_CALLBACK(on_message), page->view, 0);
    g_signal_connect(page->view, "decide-policy", G_CALLBACK(decide_app), page);
    g_signal_connect(page->view, "notify::uri", G_CALLBACK(uri_changed), page);
    g_signal_connect(page->view, "web-process-terminated", G_CALLBACK(terminated), page);
    g_signal_connect(page->view, "permission-request", G_CALLBACK(deny_permission), NULL);
    const char *suppressed[] = {"script-dialog", "print", "authenticate", "run-file-chooser",
                               "run-color-chooser", "show-notification", "context-menu"};
    for (guint i = 0; i < G_N_ELEMENTS(suppressed); i++)
        g_signal_connect(page->view, suppressed[i], G_CALLBACK(gtk_true), NULL);
    g_signal_connect(page->window, "damage-event", G_CALLBACK(on_damage), page);
    GdkRGBA background = dark ? (GdkRGBA){0x16 / 255., 0x18 / 255., 0x1d / 255., 1} : (GdkRGBA){1, 1, 1, 1};
    webkit_web_view_set_background_color(page->view, &background);
    g_hash_table_replace(pages, &page->id, page);
    gtk_container_add(GTK_CONTAINER(page->window), GTK_WIDGET(page->view));
    resize_app(page, width, height, scale);
    gtk_widget_show_all(page->window);
    page->deadline = g_timeout_add_seconds(30, timeout_page, page);
    webkit_web_view_load_uri(page->view, url);
}

static double real(JSCValue *object, const char *name) {
    g_autoptr(JSCValue) value = jsc_value_object_get_property(object, name);
    double n = jsc_value_is_number(value) ? jsc_value_to_double(value) : NAN;
    return isfinite(n) && n >= -4 * MAX_SIDE && n <= 4 * MAX_SIDE ? n : NAN;
}

static guint modifiers(JSCValue *cmd) {
    int mods = number(cmd, "mods");
    guint state = 0;
    if (mods > 0) {
        if (mods & 1)
            state |= GDK_SHIFT_MASK;
        if (mods & 2)
            state |= GDK_CONTROL_MASK;
        if (mods & 4)
            state |= GDK_MOD1_MASK;
        if (mods & 8)
            state |= GDK_SUPER_MASK;
    }
    return state;
}

static guint32 event_time(void) {
    return (guint32)(g_get_monotonic_time() / 1000);
}

static void note_input(Page *page, JSCValue *cmd) {
    int seq = number(cmd, "seq");
    if (seq > 0) {
        page->input_seq = (guint64)seq;
        page->input_time = g_get_monotonic_time();
    }
}

// A press, release, motion, wheel or leave at a point in logical pixels.
static void pointer_event(Page *page, GdkEventType type, JSCValue *cmd) {
    GtkWidget *widget = GTK_WIDGET(page->view);
    GdkWindow *window = gtk_widget_get_window(widget);
    double x = real(cmd, "x") * page->scale, y = real(cmd, "y") * page->scale;
    if (!window || !isfinite(x) || !isfinite(y))
        return;
    GdkDevice *pointer = gdk_seat_get_pointer(gdk_display_get_default_seat(gtk_widget_get_display(widget)));
    GdkEvent *event = gdk_event_new(type);
    guint state = modifiers(cmd) | page->buttons;
    if (type == GDK_BUTTON_PRESS || type == GDK_BUTTON_RELEASE) {
        int button = number(cmd, "button");
        if (button < 1 || button > 3) {
            gdk_event_free(event);
            return;
        }
        guint mask = GDK_BUTTON1_MASK << (button - 1);
        page->buttons = type == GDK_BUTTON_PRESS ? page->buttons | mask : page->buttons & ~mask;
        event->button = (GdkEventButton){.type = type, .window = g_object_ref(window), .time = event_time(),
                                         .x = x, .y = y, .x_root = x, .y_root = y, .state = state,
                                         .button = button, .device = pointer};
    } else if (type == GDK_MOTION_NOTIFY) {
        event->motion = (GdkEventMotion){.type = type, .window = g_object_ref(window), .time = event_time(),
                                         .x = x, .y = y, .x_root = x, .y_root = y, .state = state,
                                         .device = pointer};
    } else if (type == GDK_SCROLL) {
        double dx = real(cmd, "dx"), dy = real(cmd, "dy");
        event->scroll = (GdkEventScroll){.type = type, .window = g_object_ref(window), .time = event_time(),
                                         .x = x, .y = y, .x_root = x, .y_root = y, .state = state,
                                         .direction = GDK_SCROLL_SMOOTH, .device = pointer,
                                         .delta_x = isfinite(dx) ? dx : 0, .delta_y = isfinite(dy) ? dy : 0};
    } else {
        event->crossing = (GdkEventCrossing){.type = type, .window = g_object_ref(window), .time = event_time(),
                                             .x = x, .y = y, .x_root = x, .y_root = y, .state = state,
                                             .mode = GDK_CROSSING_NORMAL, .detail = GDK_NOTIFY_NONLINEAR};
    }
    gdk_event_set_device(event, pointer);
    gdk_event_set_source_device(event, pointer);
    gtk_widget_event(widget, event);
    gdk_event_free(event);
}

// A whole keystroke: a GDK keyval, or the character it types, with modifiers.
static void keystroke(Page *page, JSCValue *cmd) {
    g_autoptr(JSCValue) keyval_value = jsc_value_object_get_property(cmd, "keyval");
    double requested = jsc_value_is_number(keyval_value) ? jsc_value_to_double(keyval_value) : 0;
    guint keyval = requested > 0 && requested <= 0x1ffffff ? (guint)requested : 0;
    g_autoptr(JSCValue) text = jsc_value_object_get_property(cmd, "char");
    if (!keyval && jsc_value_is_string(text)) {
        g_autofree char *c = jsc_value_to_string(text);
        if (g_utf8_validate(c, -1, NULL) && g_utf8_strlen(c, -1) == 1)
            keyval = gdk_unicode_to_keyval(g_utf8_get_char(c));
    }
    GtkWidget *widget = GTK_WIDGET(page->view);
    GdkWindow *window = gtk_widget_get_window(widget);
    if (!keyval || !window)
        return;
    GdkDisplay *display = gtk_widget_get_display(widget);
    GdkEvent *event = gdk_event_new(GDK_KEY_PRESS);
    event->key.window = g_object_ref(window);
    event->key.time = event_time();
    event->key.keyval = keyval;
    event->key.state = modifiers(cmd);
    gunichar unicode = gdk_keyval_to_unicode(keyval);
    char utf8[8] = {0};
    if (unicode && !(event->key.state & (GDK_CONTROL_MASK | GDK_MOD1_MASK)))
        g_unichar_to_utf8(unicode, utf8);
    event->key.string = g_strdup(utf8);
    event->key.length = (gint)strlen(utf8);
    GdkKeymapKey *keys;
    int count;
    if (gdk_keymap_get_entries_for_keyval(gdk_keymap_get_for_display(display), keyval, &keys, &count)) {
        event->key.hardware_keycode = keys[0].keycode;
        event->key.group = keys[0].group;
        g_free(keys);
    }
    gdk_event_set_device(event, gdk_seat_get_keyboard(gdk_display_get_default_seat(display)));
    g_autoptr(JSCValue) paste = jsc_value_object_get_property(cmd, "paste");
    if (jsc_value_is_string(paste)) {
        // the host's clipboard, for the paste event this key fires
        g_autofree char *quoted = jsc_value_to_json(paste, 0);
        g_autofree char *script = g_strdup_printf("globalThis.trameHostClipboard=%s", quoted);
        webkit_web_view_evaluate_javascript(page->view, script, -1, APP_WORLD, NULL, NULL, NULL, NULL);
    }
    note_input(page, cmd);
    gtk_widget_event(widget, event);
    event->key.type = GDK_KEY_RELEASE;
    event->key.time = event_time();
    gtk_widget_event(widget, event);
    gdk_event_free(event);
}

// WebKit's own focus-in also marks the offscreen window active, so the caret shows.
static void focus_page(Page *page, gboolean in) {
    GtkWidget *widget = GTK_WIDGET(page->view);
    GdkWindow *window = gtk_widget_get_window(widget);
    if (!window)
        return;
    if (in)
        gtk_widget_grab_focus(widget);
    GdkEvent *event = gdk_event_new(GDK_FOCUS_CHANGE);
    event->focus_change.window = g_object_ref(window);
    event->focus_change.send_event = TRUE;
    event->focus_change.in = in;
    gtk_widget_send_focus_change(widget, event);
    gdk_event_free(event);
}

static void app_command(Page *page, const char *op, JSCValue *cmd) {
    if (g_str_equal(op, "keystroke")) {
        keystroke(page, cmd);
    } else if (g_str_equal(op, "text")) {
        g_autoptr(JSCValue) value = jsc_value_object_get_property(cmd, "text");
        if (jsc_value_is_string(value)) {
            g_autofree char *text = jsc_value_to_string(value);
            if (*text && strlen(text) <= MAX_MESSAGE && g_utf8_validate(text, -1, NULL)) {
                note_input(page, cmd);
                webkit_web_view_execute_editing_command_with_argument(page->view, "InsertText", text);
            }
        }
    } else if (g_str_equal(op, "button")) {
        g_autoptr(JSCValue) press = jsc_value_object_get_property(cmd, "press");
        note_input(page, cmd);
        pointer_event(page, jsc_value_to_boolean(press) ? GDK_BUTTON_PRESS : GDK_BUTTON_RELEASE, cmd);
    } else if (g_str_equal(op, "motion")) {
        pointer_event(page, GDK_MOTION_NOTIFY, cmd);
    } else if (g_str_equal(op, "scroll")) {
        note_input(page, cmd);
        pointer_event(page, GDK_SCROLL, cmd);
    } else if (g_str_equal(op, "leave")) {
        pointer_event(page, GDK_LEAVE_NOTIFY, cmd);
    } else if (g_str_equal(op, "focus")) {
        g_autoptr(JSCValue) focused = jsc_value_object_get_property(cmd, "focused");
        focus_page(page, jsc_value_to_boolean(focused));
    }
}

static void command(const char *line) {
    g_autoptr(JSCValue) cmd = jsc_value_new_from_json(json, line);
    if (!cmd || !jsc_value_is_object(cmd))
        return;
    g_autoptr(JSCValue) command_id = jsc_value_object_get_property(cmd, "id");
    g_autofree char *id_text = jsc_value_to_string(command_id);
    guint64 id;
    if (!g_ascii_string_to_unsigned(id_text, 10, 0, G_MAXUINT64, &id, NULL))
        return;
    g_autoptr(JSCValue) operation = jsc_value_object_get_property(cmd, "op");
    g_autofree char *op = jsc_value_to_string(operation);
    Page *page = g_hash_table_lookup(pages, &id);
    if (g_str_equal(op, "remove")) {
        g_hash_table_remove(pages, &id);
    } else if (g_str_equal(op, "load") || g_str_equal(op, "resize") || g_str_equal(op, "app")) {
        int width = number(cmd, "width"), height = number(cmd, "height");
        if (width <= 0 || height <= 0 || width * height > MAX_PIXELS) {
            text_event(&(Page){.id = id}, "error", "\"WebKit viewport exceeds its size limit\"");
            return;
        }
        double scale = real(cmd, "scale");
        scale = isfinite(scale) ? scale : 1;
        if (g_str_equal(op, "app")) {
            g_autoptr(JSCValue) url = jsc_value_object_get_property(cmd, "url");
            g_autoptr(JSCValue) scope = jsc_value_object_get_property(cmd, "scope");
            g_autoptr(JSCValue) dark = jsc_value_object_get_property(cmd, "dark");
            if (app_mode && !page && jsc_value_is_string(url) && jsc_value_is_string(scope)) {
                g_autofree char *url_text = jsc_value_to_string(url);
                g_autofree char *scope_text = jsc_value_to_string(scope);
                if (g_str_has_prefix(url_text, scope_text) && g_str_has_prefix(scope_text, "http://127.0.0.1:"))
                    load_app(id, url_text, scope_text, width, height, scale, jsc_value_to_boolean(dark));
            }
        } else if (page && page->app) {
            if (!page->stopped && (page->width != width || page->height != height || page->scale != scale))
                resize_app(page, width, height, scale);
        } else if (g_str_equal(op, "load")) {
            g_autoptr(JSCValue) value = jsc_value_object_get_property(cmd, "html");
            if (jsc_value_is_string(value)) {
                g_autofree char *html = jsc_value_to_string(value);
                load_page(id, html, width, height);
            }
        } else if (page && !page->stopped && (page->width != width || page->height != height)) {
            resize_page(page, width, height);
        }
    } else if (page && page->app) {
        if (!page->stopped)
            app_command(page, op, cmd);
    } else if (g_str_equal(op, "key") && page && !page->stopped) {
        key_event(page, cmd);
    } else if (g_str_equal(op, "click") && page && !page->stopped) {
        int x = number(cmd, "x"), y = number(cmd, "y");
        if (x >= 0 && y >= 0 && x < page->width && y < page->height) {
            GtkWidget *widget = GTK_WIDGET(page->view);
            GdkWindow *window = gtk_widget_get_window(widget);
            if (!window)
                return;
            GdkSeat *seat = gdk_display_get_default_seat(gtk_widget_get_display(widget));
            gtk_widget_grab_focus(widget);
            GdkEvent *event = gdk_event_new(GDK_BUTTON_PRESS);
            event->button.window = g_object_ref(window);
            event->button.button = GDK_BUTTON_PRIMARY;
            event->button.time = GDK_CURRENT_TIME;
            event->button.x = x;
            event->button.y = y;
            gdk_event_set_device(event, gdk_seat_get_pointer(seat));
            gtk_widget_event(widget, event);
            event->button.type = GDK_BUTTON_RELEASE;
            event->button.state = GDK_BUTTON1_MASK;
            gtk_widget_event(widget, event);
            gdk_event_free(event);
            schedule(page);
        }
    }
}

static gboolean read_commands(gint fd, GIOCondition condition, gpointer data) {
    GString *buffer = data;
    char chunk[32768];
    ssize_t count = read(fd, chunk, sizeof(chunk));
    if (count < 0 && (errno == EINTR || errno == EAGAIN) && !(condition & (G_IO_ERR | G_IO_HUP)))
        return G_SOURCE_CONTINUE;
    if (count <= 0 || buffer->len + (size_t)count > MAX_COMMAND) {
        gtk_main_quit();
        return G_SOURCE_REMOVE;
    }
    const char *start = chunk, *end = chunk + count, *newline;
    while ((newline = memchr(start, '\n', end - start))) {
        g_string_append_len(buffer, start, newline - start);
        command(buffer->str);
        g_string_truncate(buffer, 0);
        start = newline + 1;
    }
    g_string_append_len(buffer, start, end - start);
    return G_SOURCE_CONTINUE;
}

// WebKit uses Unix sockets for IPC and bubblewrap needs netlink to set up its sandbox.
// App pages also reach the loopback backend over IP.
static gboolean restrict_sockets(gboolean network) {
    guint32 inet = network ? AF_INET : AF_UNIX, inet6 = network ? AF_INET6 : AF_UNIX;
    struct sock_filter rules[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socket, 0, 5),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 3, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_NETLINK, 2, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, inet, 1, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, inet6, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
    };
    struct sock_fprog program = {.len = G_N_ELEMENTS(rules), .filter = rules};
    return prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0 &&
           prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) == 0;
}

int main(int argc, char **argv) {
    app_mode = argc > 1 && g_str_equal(argv[1], "--app");
    perf = g_getenv("TRAME_DESKTOP_TRACE_PERF") != NULL;
    perf_mark("helper_start");
    output = fdopen(fcntl(STDOUT_FILENO, F_DUPFD_CLOEXEC, 3), "wb");
    if (!output || dup2(STDERR_FILENO, STDOUT_FILENO) < 0 || !restrict_sockets(app_mode))
        return 1;
    g_setenv("GDK_SCALE", "1", TRUE);
    g_unsetenv("WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS");
    if (!gtk_init_check(NULL, NULL))
        return 1;
    perf_mark("helper_gtk_ready");
    GObjectClass *view_class = g_type_class_ref(WEBKIT_TYPE_WEB_VIEW);
    gboolean has_policy = g_object_class_find_property(view_class, "default-content-security-policy") != NULL;
    g_type_class_unref(view_class);
    if (!has_policy) {
        g_printerr("WebKitGTK 2.38 or later is required for sandboxed documents.\n");
        return 1;
    }
    context = webkit_web_context_new_ephemeral();
    webkit_web_context_set_sandbox_enabled(context, TRUE);
    if (!webkit_web_context_get_sandbox_enabled(context))
        return 1;
    webkit_cookie_manager_set_accept_policy(webkit_web_context_get_cookie_manager(context),
                                            app_mode ? WEBKIT_COOKIE_POLICY_ACCEPT_NO_THIRD_PARTY
                                                     : WEBKIT_COOKIE_POLICY_ACCEPT_NEVER);
    g_signal_connect(context, "download-started", G_CALLBACK(deny_download), NULL);
    settings = webkit_settings_new();
    g_object_set(settings, "hardware-acceleration-policy", WEBKIT_HARDWARE_ACCELERATION_POLICY_NEVER,
                 "enable-webrtc", FALSE, "enable-media-stream", FALSE, "enable-dns-prefetching", FALSE,
                 "enable-html5-local-storage", FALSE, "enable-page-cache", FALSE,
                 "javascript-can-open-windows-automatically", FALSE, "javascript-can-access-clipboard", FALSE,
                 "enable-fullscreen", FALSE, "enable-webgl", FALSE, NULL);
    if (app_mode) {
        // what an iframe in the web app gets: storage, clipboard; no smooth-scroll animation frames
        g_object_set(settings, "enable-html5-local-storage", TRUE, "javascript-can-access-clipboard", TRUE,
                     "enable-smooth-scrolling", FALSE, NULL);
        g_object_set(gtk_settings_get_default(), "gtk-cursor-blink", FALSE, NULL);
    }
    spares = g_ptr_array_new_with_free_func((GDestroyNotify)destroy_page);
    pages = g_hash_table_new_full(g_int64_hash, g_int64_equal, NULL, remove_page);
    if (!app_mode) {
        // starts the content process now and keeps it when the last preview closes
        keeper = g_object_ref_sink(g_object_new(WEBKIT_TYPE_WEB_VIEW, "web-context", context, "settings", settings,
                                                "default-content-security-policy", policy, NULL));
        webkit_web_view_load_html(keeper, "", NULL);
    }
    json = jsc_context_new();
    GString *buffer = g_string_new(NULL);
    g_unix_fd_add(STDIN_FILENO, G_IO_IN | G_IO_HUP | G_IO_ERR, read_commands, buffer);
    gtk_main();
    g_hash_table_unref(pages);
    if (keeper) {
        gtk_widget_destroy(GTK_WIDGET(keeper));
        g_object_unref(keeper);
    }
    g_string_free(buffer, TRUE);
    g_object_unref(json);
    g_object_unref(settings);
    g_object_unref(context);
    return 0;
}
