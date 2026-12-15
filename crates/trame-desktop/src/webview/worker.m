// One AppKit main loop owns every offscreen WKWebView in this helper; worker.c is the GTK counterpart.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include <fcntl.h>
#include <math.h>
#include <objc/message.h>
#include <stdio.h>
#include <sys/time.h>
#include <unistd.h>

#define MAX_SIDE 4096
#define MAX_PIXELS (8 * 1024 * 1024)
#define MAX_COMMAND (64 * 1024 * 1024)
#define MAX_MESSAGE (64 * 1024)
#define FRAME_INTERVAL 0.032
#define APP_FRAME 0.008
#define APP_BUSY 0.016
#define APP_IDLE 0.5
#define SCHEME @"trame-doc"

// The same policy WebKitGTK applies as default-content-security-policy; `sandbox` makes the origin opaque.
static NSString *const policy =
    @"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; "
    @"style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; "
    @"connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";

// Runs in its own world: reports the cursor, copies to the host clipboard, pastes the host's.
// Without an Edit menu, a ⌘ editing shortcut the page leaves alone runs its command here.
static NSString *const app_script =
    @"(()=>{const h=webkit.messageHandlers;let last='';"
    @"addEventListener('mousemove',e=>{const t=e.target instanceof Element?e.target:document.body;"
    @"let c=getComputedStyle(t).cursor;"
    @"if(c==='auto')c=t.isContentEditable||t.closest('input,textarea')?'text':'default';"
    @"if(c!==last)h.cursor.postMessage(last=c)},{capture:true,passive:true});"
    @"const copy=e=>{const s=e.clipboardData?.getData('text/plain')||String(getSelection());if(s)h.clipboard.postMessage(s)};"
    @"addEventListener('copy',copy);addEventListener('cut',copy);"
    @"const take=()=>{const s=globalThis.trameHostClipboard;globalThis.trameHostClipboard=undefined;return s};"
    @"const paste=(t,s)=>{const d=new DataTransfer();d.setData('text/plain',s);"
    @"if(t.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true,composed:true})))"
    @"document.execCommand('insertText',false,s)};"
    @"addEventListener('paste',e=>{const s=take();if(typeof s!=='string'||!e.isTrusted)return;"
    @"e.preventDefault();e.stopImmediatePropagation();paste(e.target,s)},true);"
    @"addEventListener('keydown',e=>{if(e.defaultPrevented||!e.metaKey||e.ctrlKey||e.altKey)return;"
    @"const k=e.key.toLowerCase();"
    @"if(k==='v'){const s=take();if(typeof s==='string'){e.preventDefault();paste(document.activeElement||document.body,s)}return}"
    @"const c={c:'copy',x:'cut',a:'selectAll',z:e.shiftKey?'redo':'undo'}[k];"
    @"if(c){e.preventDefault();document.execCommand(c)}})})();";
// Snapshots freeze a blinking caret in whichever phase they catch.
static NSString *const app_style =
    @"{const s=document.createElement('style');s.textContent='.cm-cursorLayer{animation:none!important}';"
    @"document.documentElement.appendChild(s)}";

static FILE *output;
static BOOL app_mode, perf;
static WKWebsiteDataStore *store;
static WKContentRuleList *rules;
static WKContentWorld *app_world;
@class Page, Documents;
static NSMutableDictionary<NSNumber *, Page *> *pages;
static Documents *documents;

static void perf_mark(NSString *format, ...) NS_FORMAT_FUNCTION(1, 2);
static void perf_mark(NSString *format, ...) {
    if (!perf)
        return;
    va_list args;
    va_start(args, format);
    NSString *line = [[NSString alloc] initWithFormat:format arguments:args];
    va_end(args);
    struct timeval now;
    gettimeofday(&now, NULL);
    long long us = (long long)now.tv_sec * 1000000 + now.tv_usec;
    fprintf(stderr, "trame_perf t=%lld.%03d %s\n", us / 1000, (int)(us % 1000), line.UTF8String);
}

static void packet(NSString *header, const void *pixels, size_t size) {
    const char *text = header.UTF8String;
    size_t len = strlen(text);
    uint32_t prefix = CFSwapInt32HostToLittle((uint32_t)len);
    if (fwrite(&prefix, 1, sizeof(prefix), output) != sizeof(prefix) || fwrite(text, 1, len, output) != len ||
        (size && fwrite(pixels, 1, size, output) != size) || fflush(output) != 0)
        _exit(1);
}

static NSString *quote(NSString *text) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:text options:NSJSONWritingFragmentsAllowed error:nil];
    return data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
}

static double now_s(void) {
    return NSProcessInfo.processInfo.systemUptime;
}

static void set_flag(id object, const char *selector, BOOL value) {
    SEL sel = sel_registerName(selector);
    if ([object respondsToSelector:sel])
        ((void (*)(id, SEL, BOOL))objc_msgSend)(object, sel, value);
}

// Holds each document until WebKit requests it, then serves it once with the sandbox policy.
@interface Documents : NSObject <WKURLSchemeHandler>
@property NSMutableDictionary<NSURL *, NSData *> *pending;
@end

@implementation Documents
- (instancetype)init {
    self = [super init];
    _pending = [NSMutableDictionary dictionary];
    return self;
}
- (void)webView:(WKWebView *)view startURLSchemeTask:(id<WKURLSchemeTask>)task {
    (void)view;
    NSURL *url = task.request.URL;
    NSData *body = url ? _pending[url] : nil;
    if (!body) {
        [task didFailWithError:[NSError errorWithDomain:NSURLErrorDomain code:NSURLErrorFileDoesNotExist userInfo:nil]];
        return;
    }
    [_pending removeObjectForKey:url];
    NSDictionary *headers = @{
        @"Content-Type" : @"text/html; charset=utf-8",
        @"Content-Security-Policy" : policy,
        @"Content-Length" : [NSString stringWithFormat:@"%lu", (unsigned long)body.length],
    };
    [task didReceiveResponse:[[NSHTTPURLResponse alloc] initWithURL:url statusCode:200 HTTPVersion:@"HTTP/1.1"
                                                        headerFields:headers]];
    [task didReceiveData:body];
    [task didFinish];
}
- (void)webView:(WKWebView *)view stopURLSchemeTask:(id<WKURLSchemeTask>)task {
    (void)view;
    (void)task;
}
@end

// WebKit asks the window whether it is key: a focused page answers yes without activating the helper.
@interface OffscreenWindow : NSWindow
@property BOOL focused;
@end

@implementation OffscreenWindow
- (BOOL)canBecomeKeyWindow {
    return YES;
}
- (BOOL)isKeyWindow {
    return _focused;
}
- (NSRect)constrainFrameRect:(NSRect)rect toScreen:(NSScreen *)screen {
    (void)screen;
    return rect;
}
@end

// Context menus would run a modal tracking loop offscreen.
@interface PageView : WKWebView
@end

@implementation PageView
- (void)willOpenMenu:(NSMenu *)menu withEvent:(NSEvent *)event {
    (void)event;
    [menu removeAllItems];
    dispatch_async(dispatch_get_main_queue(), ^{
      [menu cancelTrackingWithoutAnimation];
    });
}
@end

// Script messages hold the page weakly: the content controller retains its handlers.
@interface Messages : NSObject <WKScriptMessageHandler>
@property(weak) Page *page;
@end

@interface Page : NSObject <WKNavigationDelegate, WKUIDelegate>
@property uint64_t ident;
@property OffscreenWindow *window;
@property PageView *view;
@property NSURL *document;
@property int width, height, captureWidth, captureHeight, reportedHeight;
@property double scale;
@property BOOL initial, ready, dirty, capturing, stopped, app, full;
@property NSString *scope;
@property NSTimer *timer, *deadline;
// app pages: the last frame sent, diffed against each snapshot for the damaged rectangle
@property NSMutableData *last;
@property uint64_t inputSeq;
@property double inputTime, lastChange;
@property NSUInteger buttons;
@property int clicks, clickButton;
@property double clickTime;
@property BOOL hovering;
@property NSPoint clickAt;
- (void)fail:(NSString *)quotedReason;
- (void)schedule;
- (void)received:(WKScriptMessage *)message;
@end

@implementation Messages
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    (void)controller;
    [self.page received:message];
}
@end

static void text_event(uint64_t ident, NSString *event, NSString *quoted) {
    packet([NSString stringWithFormat:@"{\"id\":%llu,\"event\":\"%@\",\"message\":%@}", ident, event, quoted], NULL, 0);
}

static void string_event(Page *page, NSString *event, NSString *field, NSString *text) {
    NSString *quoted = quote(text);
    if (!quoted || strlen(quoted.UTF8String) > MAX_MESSAGE)
        return;
    packet([NSString stringWithFormat:@"{\"id\":%llu,\"event\":\"%@\",\"%@\":%@}", page.ident, event, field, quoted],
           NULL, 0);
}

static NSTimer *after(double seconds, void (^block)(void)) {
    NSTimer *timer = [NSTimer timerWithTimeInterval:seconds repeats:NO block:^(NSTimer *t) {
      (void)t;
      block();
    }];
    [NSRunLoop.mainRunLoop addTimer:timer forMode:NSRunLoopCommonModes];
    return timer;
}

// Draws a snapshot into little-endian premultiplied BGRA, the frame format of the protocol.
static NSMutableData *bgra(CGImageRef image, int width, int height) {
    NSMutableData *pixels = [NSMutableData dataWithLength:(size_t)width * height * 4];
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef context =
        CGBitmapContextCreate(pixels.mutableBytes, width, height, 8, (size_t)width * 4, space,
                              kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
    CGColorSpaceRelease(space);
    if (!context)
        return nil;
    CGContextSetInterpolationQuality(context, kCGInterpolationHigh);
    CGContextSetBlendMode(context, kCGBlendModeCopy);
    CGContextDrawImage(context, CGRectMake(0, 0, width, height), image);
    CGContextRelease(context);
    return pixels;
}

static NSEventModifierFlags modifiers(NSDictionary *cmd);
static int number(NSDictionary *cmd, NSString *name);
static double real(NSDictionary *cmd, NSString *name);

@implementation Page

- (void)fail:(NSString *)quotedReason {
    if (!_stopped) {
        _stopped = YES;
        text_event(_ident, @"error", quotedReason);
    }
}

- (void)clearDeadline {
    [_deadline invalidate];
    _deadline = nil;
}

- (void)startDeadline:(double)seconds {
    __weak Page *weak = self;
    _deadline = after(seconds, ^{
      Page *page = weak;
      page.deadline = nil;
      [page fail:@"\"WebKit timed out waiting for rendered content\""];
    });
}

// The window's scale, or the app's when it asked for one: WebKit renders the snapshot at that density.
- (WKSnapshotConfiguration *)snapshotConfiguration:(double)scale {
    WKSnapshotConfiguration *config = [WKSnapshotConfiguration new];
    config.rect = NSMakeRect(0, 0, _width, _height);
    config.afterScreenUpdates = NO;
    double backing = _window.backingScaleFactor > 0 ? _window.backingScaleFactor : 1;
    config.snapshotWidth = @(_width * scale / backing);
    return config;
}

// Report pages

- (void)schedule {
    _dirty = YES;
    if (_stopped || !_ready || _capturing || _timer)
        return;
    // a page's first snapshot is taken at once
    __weak Page *weak = self;
    _timer = after(_captureWidth ? FRAME_INTERVAL : 0, ^{
      [weak capture];
    });
}

- (void)capture {
    _timer = nil;
    if (_stopped)
        return;
    _dirty = NO;
    _capturing = YES;
    _captureWidth = _width;
    _captureHeight = _height;
    perf_mark(@"helper_snapshot token=%llu size=%dx%d", _ident, _width, _height);
    double scale = _window.backingScaleFactor > 0 ? _window.backingScaleFactor : 1;
    __weak Page *weak = self;
    [_view takeSnapshotWithConfiguration:[self snapshotConfiguration:scale]
                       completionHandler:^(NSImage *image, NSError *error) {
                         (void)error;
                         [weak snapshotDone:image scale:scale];
                       }];
}

- (void)snapshotDone:(NSImage *)image scale:(double)scale {
    _capturing = NO;
    if (_stopped)
        return;
    CGImageRef cg = [image CGImageForProposedRect:NULL context:nil hints:nil];
    if (!cg) {
        [self fail:@"\"Could not capture WebKit snapshot\""];
        return;
    }
    perf_mark(@"helper_snapshot_done token=%llu size=%zux%zu", _ident, CGImageGetWidth(cg), CGImageGetHeight(cg));
    if (_captureWidth != _width || _captureHeight != _height) {
        [self schedule];
        return;
    }
    // device pixels within the frame limits, else the viewport
    int width = (int)lround(_width * scale), height = (int)lround(_height * scale);
    if (width > MAX_SIDE || height > MAX_SIDE || (int64_t)width * height > MAX_PIXELS) {
        width = _width;
        height = _height;
    }
    NSMutableData *pixels = bgra(cg, width, height);
    if (!pixels) {
        [self fail:@"\"Could not scale WebKit snapshot\""];
        return;
    }
    packet([NSString stringWithFormat:@"{\"id\":%llu,\"event\":\"frame\",\"width\":%d,\"height\":%d}", _ident, width,
                                      height],
           pixels.bytes, pixels.length);
    perf_mark(@"helper_frame_sent token=%llu size=%dx%d", _ident, width, height);
    [self clearDeadline];
    if (_dirty)
        [self schedule];
}

- (void)received:(WKScriptMessage *)message {
    if (_stopped)
        return;
    NSString *name = message.name;
    id body = message.body;
    if ([name isEqualToString:@"dirty"]) {
        if (!_ready)
            perf_mark(@"helper_ready token=%llu", _ident);
        _ready = YES;
        [self schedule];
    } else if ([name isEqualToString:@"height"] && [body isKindOfClass:NSNumber.class]) {
        double height = [body doubleValue];
        if (!isfinite(height) || height < 0)
            return;
        int bounded = (int)fmin(fmax(height, 1), MAX_SIDE);
        perf_mark(@"helper_height token=%llu height=%d", _ident, bounded);
        if (bounded != _reportedHeight) {
            _reportedHeight = bounded;
            packet([NSString stringWithFormat:@"{\"id\":%llu,\"event\":\"height\",\"height\":%d}", _ident, bounded],
                   NULL, 0);
        }
    } else if ([name isEqualToString:@"clipboard"] && _app && [body isKindOfClass:NSString.class]) {
        if (strlen([body UTF8String]) <= MAX_MESSAGE)
            string_event(self, @"clipboard", @"text", body);
    } else if ([name isEqualToString:@"cursor"] && _app && [body isKindOfClass:NSString.class]) {
        if (strlen([body UTF8String]) <= 256)
            string_event(self, @"cursor", @"cursor", body);
    } else if (([name isEqualToString:@"message"] || [name isEqualToString:@"error"]) &&
               [body isKindOfClass:NSString.class]) {
        NSString *quoted = quote(body);
        if (quoted && strlen(quoted.UTF8String) <= MAX_MESSAGE) {
            if ([name isEqualToString:@"error"])
                [self fail:quoted];
            else
                text_event(_ident, @"message", quoted);
        }
    }
}

- (void)resize:(int)width height:(int)height {
    _width = width;
    _height = height;
    [_window setContentSize:NSMakeSize(width, height)];
    [self schedule];
}

// App pages

- (void)scheduleApp:(double)delay {
    if (_stopped || _capturing)
        return;
    if (_timer) {
        if (_timer.fireDate.timeIntervalSinceNow <= delay)
            return;
        [_timer invalidate];
    }
    __weak Page *weak = self;
    _timer = after(delay, ^{
      [weak captureApp];
    });
}

- (void)captureApp {
    _timer = nil;
    if (_stopped)
        return;
    _capturing = YES;
    double scale = _scale;
    __weak Page *weak = self;
    [_view takeSnapshotWithConfiguration:[self snapshotConfiguration:scale]
                       completionHandler:^(NSImage *image, NSError *error) {
                         (void)error;
                         [weak appSnapshotDone:image];
                       }];
}

// Sends the rectangle that changed since the last frame, or all of it after a resize.
- (void)appSnapshotDone:(NSImage *)image {
    _capturing = NO;
    if (_stopped)
        return;
    int width = (int)(_width * _scale), height = (int)(_height * _scale);
    CGImageRef cg = [image CGImageForProposedRect:NULL context:nil hints:nil];
    NSMutableData *pixels = cg && width > 0 && height > 0 ? bgra(cg, width, height) : nil;
    if (!pixels) {
        [self fail:@"\"Could not read the WebKit window\""];
        return;
    }
    BOOL full = _full || _captureWidth != width || _captureHeight != height || !_last;
    int top = 0, bottom = height, left = 0, right = width;
    if (!full) {
        const uint32_t *now = pixels.bytes, *was = _last.bytes;
        while (top < height && !memcmp(now + (size_t)top * width, was + (size_t)top * width, (size_t)width * 4))
            top++;
        while (bottom > top &&
               !memcmp(now + (size_t)(bottom - 1) * width, was + (size_t)(bottom - 1) * width, (size_t)width * 4))
            bottom--;
        left = width;
        right = 0;
        for (int y = top; y < bottom; y++)
            for (int x = 0; x < width; x++)
                if (now[(size_t)y * width + x] != was[(size_t)y * width + x]) {
                    left = x < left ? x : left;
                    right = x + 1 > right ? x + 1 : right;
                }
    }
    double now = now_s();
    if (top >= bottom || left >= right) {
        // nothing changed: look again soon after an input, else at the idle rate
        [self scheduleApp:now - _inputTime < 0.5 ? APP_BUSY : APP_IDLE];
        return;
    }
    int w = right - left, h = bottom - top;
    NSMutableData *rect = [NSMutableData dataWithLength:(size_t)w * h * 4];
    for (int y = 0; y < h; y++)
        memcpy((uint32_t *)rect.mutableBytes + (size_t)y * w, (const uint32_t *)pixels.bytes + (size_t)(top + y) * width + left,
               (size_t)w * 4);
    // the first change after an input answers it
    uint64_t seq = _inputSeq;
    packet([NSString stringWithFormat:@"{\"id\":%llu,\"event\":\"frame\",\"width\":%d,\"height\":%d,\"x\":%d,\"y\":%d,"
                                      @"\"w\":%d,\"h\":%d,\"seq\":%llu,\"input_us\":%lld}",
                                      _ident, width, height, left, top, w, h, seq,
                                      seq ? (long long)((now - _inputTime) * 1e6) : 0LL],
           rect.bytes, rect.length);
    _inputSeq = 0;
    _last = pixels;
    _captureWidth = width;
    _captureHeight = height;
    _full = NO;
    _lastChange = now;
    [self clearDeadline];
    [self scheduleApp:APP_FRAME];
}

// Renders at device pixels: the snapshot is `scale` times the logical size.
- (void)resizeApp:(int)width height:(int)height scale:(double)scale {
    scale = fmin(fmax(scale, 1), 4);
    while (scale > 1 && ((double)width * scale > MAX_SIDE || (double)height * scale > MAX_SIDE ||
                         (double)width * height * scale * scale > MAX_PIXELS))
        scale = fmax(1, scale - 0.25);
    _scale = scale;
    _width = width;
    _height = height;
    _full = YES;
    [_window setContentSize:NSMakeSize(width, height)];
    [self scheduleApp:0];
}

- (BOOL)inScope:(NSString *)url {
    return [url hasPrefix:_scope] || [url hasPrefix:@"about:"] || [url hasPrefix:@"data:"] || [url hasPrefix:@"blob:"];
}

- (void)noteInput:(NSDictionary *)cmd {
    int seq = number(cmd, @"seq");
    if (seq > 0) {
        _inputSeq = (uint64_t)seq;
        _inputTime = now_s();
    }
    if (_app)
        [self scheduleApp:APP_FRAME];
}

// Navigation

- (void)webView:(WKWebView *)view
    decidePolicyForNavigationAction:(WKNavigationAction *)action
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decision {
    (void)view;
    NSString *url = action.request.URL.absoluteString ?: @"";
    BOOL download = NO;
    if (@available(macOS 11.3, *))
        download = action.shouldPerformDownload;
    if (download) {
        decision(WKNavigationActionPolicyCancel);
    } else if (!_app) {
        BOOL allow = _initial && action.targetFrame.isMainFrame && [action.request.URL isEqual:_document];
        _initial = NO;
        decision(allow ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
    } else if ([self inScope:url]) {
        decision(WKNavigationActionPolicyAllow);
    } else {
        // other links open in the system browser, as from an iframe
        if ([self userInitiated:action] && ([url hasPrefix:@"http://"] || [url hasPrefix:@"https://"]))
            string_event(self, @"open", @"url", url);
        decision(WKNavigationActionPolicyCancel);
    }
}

- (BOOL)userInitiated:(WKNavigationAction *)action {
    SEL sel = sel_registerName("_isUserInitiated");
    if ([action respondsToSelector:sel])
        return ((BOOL (*)(id, SEL))objc_msgSend)(action, sel);
    return action.navigationType == WKNavigationTypeLinkActivated;
}

- (void)webView:(WKWebView *)view
    decidePolicyForNavigationResponse:(WKNavigationResponse *)response
                      decisionHandler:(void (^)(WKNavigationResponsePolicy))decision {
    (void)view;
    NSString *scheme = response.response.URL.scheme.lowercaseString ?: @"";
    // no downloads
    BOOL allow = response.canShowMIMEType &&
                 (_app || [scheme isEqualToString:SCHEME] || [scheme isEqualToString:@"about"] ||
                  [scheme isEqualToString:@"data"]);
    decision(allow ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
}

- (void)webView:(WKWebView *)view didCommitNavigation:(WKNavigation *)navigation {
    (void)view;
    (void)navigation;
    _initial = NO;
    perf_mark(@"helper_committed token=%llu", _ident);
}

- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    (void)view;
    (void)navigation;
    perf_mark(@"helper_loaded token=%llu", _ident);
    if (_app)
        [self scheduleApp:APP_FRAME];
    else if (_ready)
        [self schedule];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view {
    (void)view;
    [self fail:@"\"WebKit content process stopped\""];
}

- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    (void)path;
    (void)object;
    (void)change;
    (void)context;
    NSString *url = _view.URL.absoluteString;
    if (url && !_stopped)
        string_event(self, @"location", @"url", url);
}

// Dialogs, new windows, file choosers and permissions are refused.

- (WKWebView *)webView:(WKWebView *)view
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)action
                    windowFeatures:(WKWindowFeatures *)features {
    (void)view;
    (void)configuration;
    (void)features;
    NSString *url = action.request.URL.absoluteString ?: @"";
    if (_app && [self userInitiated:action] && ([url hasPrefix:@"http://"] || [url hasPrefix:@"https://"]))
        string_event(self, @"open", @"url", url);
    return nil;
}

- (void)webView:(WKWebView *)view
    runJavaScriptAlertPanelWithMessage:(NSString *)message
                      initiatedByFrame:(WKFrameInfo *)frame
                     completionHandler:(void (^)(void))done {
    (void)view;
    (void)message;
    (void)frame;
    done();
}

- (void)webView:(WKWebView *)view
    runJavaScriptConfirmPanelWithMessage:(NSString *)message
                        initiatedByFrame:(WKFrameInfo *)frame
                       completionHandler:(void (^)(BOOL))done {
    (void)view;
    (void)message;
    (void)frame;
    done(NO);
}

- (void)webView:(WKWebView *)view
    runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt
                              defaultText:(NSString *)text
                         initiatedByFrame:(WKFrameInfo *)frame
                        completionHandler:(void (^)(NSString *))done {
    (void)view;
    (void)prompt;
    (void)text;
    (void)frame;
    done(nil);
}

- (void)webView:(WKWebView *)view
    runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
              initiatedByFrame:(WKFrameInfo *)frame
             completionHandler:(void (^)(NSArray<NSURL *> *))done {
    (void)view;
    (void)parameters;
    (void)frame;
    done(nil);
}

- (void)webView:(WKWebView *)view
    requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin
                          initiatedByFrame:(WKFrameInfo *)frame
                                      type:(WKMediaCaptureType)type
                           decisionHandler:(void (^)(WKPermissionDecision))decision API_AVAILABLE(macos(12.0)) {
    (void)view;
    (void)origin;
    (void)frame;
    (void)type;
    decision(WKPermissionDecisionDeny);
}

// Input

- (NSPoint)point:(double)x y:(double)y {
    return NSMakePoint(x, _height - y);
}

- (NSEvent *)mouse:(NSEventType)type at:(NSPoint)at flags:(NSEventModifierFlags)flags clicks:(NSInteger)clicks {
    return [NSEvent mouseEventWithType:type location:at modifierFlags:flags timestamp:now_s()
                          windowNumber:_window.windowNumber context:nil eventNumber:0 clickCount:clicks
                              pressure:type == NSEventTypeLeftMouseDown ? 1 : 0];
}

- (void)focus:(BOOL)focused {
    if (focused)
        [_window makeFirstResponder:_view];
    _window.focused = focused;
    [NSNotificationCenter.defaultCenter
        postNotificationName:focused ? NSWindowDidBecomeKeyNotification : NSWindowDidResignKeyNotification
                      object:_window];
}

// A press or release of button 1–3, counting multiple clicks as AppKit does.
- (void)button:(BOOL)press cmd:(NSDictionary *)cmd {
    int button = number(cmd, @"button");
    double x = real(cmd, @"x"), y = real(cmd, @"y");
    if (button < 1 || button > 3 || !isfinite(x) || !isfinite(y))
        return;
    NSPoint at = [self point:x y:y];
    double now = now_s();
    if (press) {
        BOOL again = button == _clickButton && now - _clickTime < NSEvent.doubleClickInterval &&
                     fabs(at.x - _clickAt.x) < 5 && fabs(at.y - _clickAt.y) < 5;
        _clicks = again ? _clicks + 1 : 1;
        _clickButton = button;
        _clickTime = now;
        _clickAt = at;
        _buttons |= 1u << (button - 1);
    } else {
        _buttons &= ~(1u << (button - 1));
    }
    static const NSEventType down[] = {NSEventTypeLeftMouseDown, NSEventTypeOtherMouseDown, NSEventTypeRightMouseDown};
    static const NSEventType up[] = {NSEventTypeLeftMouseUp, NSEventTypeOtherMouseUp, NSEventTypeRightMouseUp};
    NSEvent *event = [self mouse:(press ? down : up)[button - 1] at:at flags:modifiers(cmd) clicks:_clicks];
    if (button == 1)
        press ? [_view mouseDown:event] : [_view mouseUp:event];
    else if (button == 3)
        press ? [_view rightMouseDown:event] : [_view rightMouseUp:event];
    else
        press ? [_view otherMouseDown:event] : [_view otherMouseUp:event];
}

// WebKit hears hover through its tracking areas' owner, not the view's own responder methods.
- (NSTrackingArea *)trackingArea:(NSTrackingAreaOptions)option {
    for (NSTrackingArea *area in _view.trackingAreas)
        if (area.owner != _view && (area.options & option))
            return area;
    return nil;
}

- (void)crossing:(NSEventType)type at:(NSPoint)at {
    NSTrackingArea *area = [self trackingArea:NSTrackingMouseEnteredAndExited];
    if (!area || _hovering == (type == NSEventTypeMouseEntered))
        return;
    _hovering = type == NSEventTypeMouseEntered;
    NSEvent *event = [NSEvent enterExitEventWithType:type location:at modifierFlags:0 timestamp:now_s()
                                        windowNumber:_window.windowNumber context:nil eventNumber:0
                                      trackingNumber:(NSInteger)(__bridge void *)area userData:NULL];
    if (_hovering)
        [area.owner mouseEntered:event];
    else
        [area.owner mouseExited:event];
}

- (void)motion:(NSDictionary *)cmd {
    double x = real(cmd, @"x"), y = real(cmd, @"y");
    if (!isfinite(x) || !isfinite(y))
        return;
    NSPoint at = [self point:x y:y];
    NSEventModifierFlags flags = modifiers(cmd);
    [self crossing:NSEventTypeMouseEntered at:at];
    if (_buttons & 1)
        [_view mouseDragged:[self mouse:NSEventTypeLeftMouseDragged at:at flags:flags clicks:_clicks]];
    else if (_buttons & 4)
        [_view rightMouseDragged:[self mouse:NSEventTypeRightMouseDragged at:at flags:flags clicks:_clicks]];
    else if (_buttons & 2)
        [_view otherMouseDragged:[self mouse:NSEventTypeOtherMouseDragged at:at flags:flags clicks:_clicks]];
    else {
        NSEvent *event = [self mouse:NSEventTypeMouseMoved at:at flags:flags clicks:0];
        NSTrackingArea *area = [self trackingArea:NSTrackingMouseMoved];
        area ? [area.owner mouseMoved:event] : [_view mouseMoved:event];
    }
}

- (void)leave:(NSDictionary *)cmd {
    double x = real(cmd, @"x"), y = real(cmd, @"y");
    if (isfinite(x) && isfinite(y))
        [self crossing:NSEventTypeMouseExited at:[self point:x y:y]];
}

// Wheel deltas arrive in WebKitGTK's smooth units, a notch each; AppKit wants points, up positive.
- (void)scroll:(NSDictionary *)cmd {
    double x = real(cmd, @"x"), y = real(cmd, @"y"), dx = real(cmd, @"dx"), dy = real(cmd, @"dy");
    if (!isfinite(x) || !isfinite(y))
        return;
    CGEventRef cg = CGEventCreateScrollWheelEvent2(NULL, kCGScrollEventUnitPixel, 2,
                                                   (int32_t)lround(isfinite(dy) ? -dy * 54 : 0),
                                                   (int32_t)lround(isfinite(dx) ? -dx * 54 : 0), 0);
    if (!cg)
        return;
    // the global point over the window, so that AppKit resolves the window and its location in it
    NSRect frame = _window.frame;
    CGFloat top = NSScreen.screens.firstObject.frame.size.height;
    CGEventSetLocation(cg, CGPointMake(frame.origin.x + x, top - (frame.origin.y + _height - y)));
    CGEventSetIntegerValueField(cg, kCGMouseEventWindowUnderMousePointer, _window.windowNumber);
    CGEventSetIntegerValueField(cg, kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent, _window.windowNumber);
    CGEventSetFlags(cg, (CGEventFlags)modifiers(cmd));
    NSEvent *event = [NSEvent eventWithCGEvent:cg];
    CFRelease(cg);
    if (event)
        [_view scrollWheel:event];
}

- (void)keyCode:(unsigned short)code characters:(NSString *)characters plain:(NSString *)plain
          flags:(NSEventModifierFlags)flags {
    for (int i = 0; i < 2; i++) {
        NSEvent *event = [NSEvent keyEventWithType:i ? NSEventTypeKeyUp : NSEventTypeKeyDown location:NSZeroPoint
                                     modifierFlags:flags timestamp:now_s() windowNumber:_window.windowNumber
                                           context:nil characters:characters charactersIgnoringModifiers:plain
                                         isARepeat:NO keyCode:code];
        i ? [_view keyUp:event] : [_view keyDown:event];
    }
}

- (void)remove {
    _stopped = YES;
    [_timer invalidate];
    [self clearDeadline];
    if (_app)
        [_view removeObserver:self forKeyPath:@"URL"];
    [_view stopLoading];
    _view.navigationDelegate = nil;
    _view.UIDelegate = nil;
    [_view.configuration.userContentController removeAllScriptMessageHandlers];
    if (_document)
        [documents.pending removeObjectForKey:_document];
    [_window orderOut:nil];
    [_window close];
}

@end

static NSEventModifierFlags modifiers(NSDictionary *cmd) {
    int mods = number(cmd, @"mods");
    NSEventModifierFlags flags = 0;
    if (mods > 0) {
        if (mods & 1)
            flags |= NSEventModifierFlagShift;
        if (mods & 2)
            flags |= NSEventModifierFlagControl;
        if (mods & 4)
            flags |= NSEventModifierFlagOption;
        if (mods & 8)
            flags |= NSEventModifierFlagCommand;
    }
    return flags;
}

static int number(NSDictionary *cmd, NSString *name) {
    id value = cmd[name];
    double n = [value isKindOfClass:NSNumber.class] ? [value doubleValue] : -1;
    return n >= 0 && n <= MAX_SIDE ? (int)n : -1;
}

static double real(NSDictionary *cmd, NSString *name) {
    id value = cmd[name];
    double n = [value isKindOfClass:NSNumber.class] ? [value doubleValue] : NAN;
    return isfinite(n) && n >= -4 * MAX_SIDE && n <= 4 * MAX_SIDE ? n : NAN;
}

static BOOL flag(NSDictionary *cmd, NSString *name) {
    id value = cmd[name];
    return [value isKindOfClass:NSNumber.class] && [value boolValue];
}

// Keys: GDK keyvals from the host, as AppKit key codes and the characters they type

typedef struct {
    unsigned keyval;
    unsigned short code;
    unichar character;
} NamedKey;

static const NamedKey named_keys[] = {
    {0xff0d, 36, '\r'},
    {0xff09, 48, '\t'},
    {0xfe20, 48, 0x19},
    {0xff08, 51, 0x7f},
    {0xffff, 117, NSDeleteFunctionKey},
    {0xff1b, 53, 0x1b},
    {0x20, 49, ' '},
    {0xff51, 123, NSLeftArrowFunctionKey},
    {0xff52, 126, NSUpArrowFunctionKey},
    {0xff53, 124, NSRightArrowFunctionKey},
    {0xff54, 125, NSDownArrowFunctionKey},
    {0xff55, 116, NSPageUpFunctionKey},
    {0xff56, 121, NSPageDownFunctionKey},
    {0xff50, 115, NSHomeFunctionKey},
    {0xff57, 119, NSEndFunctionKey},
    {0xff63, 114, NSInsertFunctionKey},
    {0xff67, 110, NSMenuFunctionKey},
};

static const unsigned short function_codes[] = {122, 120, 99, 118, 96, 97, 98, 100, 101, 109,
                                                103, 111, 105, 107, 113, 106, 64, 79, 80, 90};

// The ANSI key code that types `c`, for the DOM's `code`; other characters get 0.
static unsigned short char_code(unichar c) {
    static const char *layout = "asdfhgzxcv\0bqweryt123465=97-80]ou[ip\0lj'k;\\,/nm.\0 `";
    if (c >= 'A' && c <= 'Z')
        c += 'a' - 'A';
    for (unsigned short i = 0; i < 51; i++)
        if (layout[i] && layout[i] == c)
            return i;
    return 0;
}

static void keystroke(Page *page, NSDictionary *cmd) {
    id requested = cmd[@"keyval"];
    double keyval_n = [requested isKindOfClass:NSNumber.class] ? [requested doubleValue] : 0;
    unsigned keyval = keyval_n > 0 && keyval_n <= 0x1ffffff ? (unsigned)keyval_n : 0;
    NSEventModifierFlags flags = modifiers(cmd);
    unsigned short code = 0;
    NSString *characters = nil;
    for (size_t i = 0; keyval && i < sizeof(named_keys) / sizeof(*named_keys); i++)
        if (named_keys[i].keyval == keyval) {
            code = named_keys[i].code;
            characters = [NSString stringWithCharacters:&named_keys[i].character length:1];
        }
    if (keyval >= 0xffbe && keyval < 0xffbe + 35) {
        unsigned n = keyval - 0xffbe;
        unichar c = NSF1FunctionKey + n;
        code = n < 20 ? function_codes[n] : 0;
        characters = [NSString stringWithCharacters:&c length:1];
    }
    id text = cmd[@"char"];
    if (!characters && !keyval && [text isKindOfClass:NSString.class] && [text length] > 0 &&
        [text rangeOfComposedCharacterSequenceAtIndex:0].length == [text length]) {
        characters = text;
        code = char_code([text characterAtIndex:0]);
    }
    if (!characters)
        return;
    id paste = cmd[@"paste"];
    if ([paste isKindOfClass:NSString.class]) {
        // the host's clipboard, for the paste this key triggers
        NSString *script = [NSString stringWithFormat:@"globalThis.trameHostClipboard=%@", quote(paste)];
        [page.view evaluateJavaScript:script inFrame:nil inContentWorld:app_world completionHandler:nil];
    }
    [page noteInput:cmd];
    // a control letter types its control character, as AppKit reports it
    NSString *typed = characters;
    unichar first = [characters characterAtIndex:0];
    if ((flags & NSEventModifierFlagControl) && characters.length == 1 && first < 128 && isalpha(first)) {
        unichar control = (unichar)(tolower(first) - 'a' + 1);
        typed = [NSString stringWithCharacters:&control length:1];
    }
    [page keyCode:code characters:typed plain:characters flags:flags];
}

// Report pages: a named key or a printable character, from the block's basic key handling.
static void key_event(Page *page, NSDictionary *cmd) {
    static NSDictionary<NSString *, NSNumber *> *names;
    if (!names)
        names = @{
            @"ArrowLeft" : @0xff51,
            @"ArrowRight" : @0xff53,
            @"ArrowUp" : @0xff52,
            @"ArrowDown" : @0xff54,
            @"Backspace" : @0xff08,
            @"Delete" : @0xffff,
            @"Home" : @0xff50,
            @"End" : @0xff57,
            @"Enter" : @0xff0d,
            @"Escape" : @0xff1b,
        };
    id key = cmd[@"key"];
    if (![key isKindOfClass:NSString.class] || [key length] == 0)
        return;
    NSMutableDictionary *stroke = [NSMutableDictionary dictionaryWithObject:@(flag(cmd, @"shift") ? 1 : 0)
                                                                     forKey:@"mods"];
    if (names[key]) {
        stroke[@"keyval"] = names[key];
    } else {
        if ([key rangeOfComposedCharacterSequenceAtIndex:0].length != [key length] ||
            [[NSCharacterSet controlCharacterSet] characterIsMember:[key characterAtIndex:0]])
            return;
        stroke[@"char"] = key;
    }
    keystroke(page, stroke);
    [page schedule];
}

static WKWebViewConfiguration *configuration(BOOL app) {
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.websiteDataStore = store;
    WKPreferences *prefs = config.preferences;
    prefs.javaScriptCanOpenWindowsAutomatically = NO;
    if (@available(macOS 12.3, *))
        prefs.elementFullscreenEnabled = NO;
    // offscreen views must keep their timers and rendering going
    if (@available(macOS 14.0, *))
        prefs.inactiveSchedulingPolicy = WKInactiveSchedulingPolicyNone;
    set_flag(prefs, "_setPeerConnectionEnabled:", NO);
    set_flag(prefs, "_setMediaDevicesEnabled:", NO);
    set_flag(prefs, "_setWebGLEnabled:", NO);
    set_flag(prefs, "_setDNSPrefetchingEnabled:", NO);
    set_flag(prefs, "_setNotificationsEnabled:", NO);
    // what an iframe in the web app gets: storage and clipboard
    set_flag(prefs, "_setJavaScriptCanAccessClipboard:", app);
    set_flag(prefs, "_setLocalStorageEnabled:", app);
    if (!app) {
        [config setURLSchemeHandler:documents forURLScheme:SCHEME];
        [config.userContentController addContentRuleList:rules];
    }
    return config;
}

static Page *make_page(uint64_t ident, BOOL app, int width, int height) {
    WKWebViewConfiguration *config = configuration(app);
    Page *page = [Page new];
    page.ident = ident;
    page.app = app;
    page.initial = YES;
    Messages *messages = [Messages new];
    messages.page = page;
    WKUserContentController *controller = config.userContentController;
    if (app) {
        [controller addUserScript:[[WKUserScript alloc] initWithSource:app_script
                                                         injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                                      forMainFrameOnly:YES
                                                        inContentWorld:app_world]];
        [controller addUserScript:[[WKUserScript alloc] initWithSource:app_style
                                                         injectionTime:WKUserScriptInjectionTimeAtDocumentEnd
                                                      forMainFrameOnly:YES
                                                        inContentWorld:app_world]];
        for (NSString *name in @[ @"cursor", @"clipboard" ])
            [controller addScriptMessageHandler:messages contentWorld:app_world name:name];
    } else {
        for (NSString *name in @[ @"dirty", @"height", @"message", @"error" ])
            [controller addScriptMessageHandler:messages contentWorld:WKContentWorld.pageWorld name:name];
    }
    NSRect frame = NSMakeRect(-30000, -30000, width, height);
    page.window = [[OffscreenWindow alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskBorderless
                                                       backing:NSBackingStoreBuffered defer:NO];
    page.window.releasedWhenClosed = NO;
    page.window.ignoresMouseEvents = YES;
    page.window.hasShadow = NO;
    page.window.excludedFromWindowsMenu = YES;
    page.window.animationBehavior = NSWindowAnimationBehaviorNone;
    page.view = [[PageView alloc] initWithFrame:NSMakeRect(0, 0, width, height) configuration:config];
    page.view.navigationDelegate = page;
    page.view.UIDelegate = page;
    page.view.allowsMagnification = NO;
    set_flag(page.view, "_setWindowOcclusionDetectionEnabled:", NO);
    page.window.contentView = page.view;
    page.width = width;
    page.height = height;
    [page.window orderFrontRegardless];
    return page;
}

static void load_page(uint64_t ident, NSString *html, int width, int height) {
    perf_mark(@"helper_load token=%llu html=%lu size=%dx%d", ident, (unsigned long)html.length, width, height);
    Page *page = make_page(ident, NO, width, height);
    pages[@(ident)] = page;
    [page startDeadline:15];
    page.document = [NSURL URLWithString:[NSString stringWithFormat:@"%@://doc/%@", SCHEME, NSUUID.UUID.UUIDString]];
    documents.pending[page.document] = [html dataUsingEncoding:NSUTF8StringEncoding];
    [page.view loadRequest:[NSURLRequest requestWithURL:page.document]];
}

static void load_app(uint64_t ident, NSString *url, NSString *scope, int width, int height, double scale, BOOL dark) {
    Page *page = make_page(ident, YES, width, height);
    page.scope = scope;
    if (@available(macOS 12.0, *))
        page.view.underPageBackgroundColor =
            dark ? [NSColor colorWithSRGBRed:0x16 / 255. green:0x18 / 255. blue:0x1d / 255. alpha:1] : NSColor.whiteColor;
    [page.view addObserver:page forKeyPath:@"URL" options:0 context:NULL];
    pages[@(ident)] = page;
    [page resizeApp:width height:height scale:scale];
    [page startDeadline:30];
    [page.view loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:url]]];
}

static void app_command(Page *page, NSString *op, NSDictionary *cmd) {
    if ([op isEqualToString:@"keystroke"]) {
        keystroke(page, cmd);
    } else if ([op isEqualToString:@"text"]) {
        id text = cmd[@"text"];
        if ([text isKindOfClass:NSString.class] && [text length] && strlen([text UTF8String]) <= MAX_MESSAGE) {
            [page noteInput:cmd];
            [(id<NSTextInputClient>)page.view insertText:text replacementRange:NSMakeRange(NSNotFound, 0)];
        }
    } else if ([op isEqualToString:@"button"]) {
        [page noteInput:cmd];
        [page button:flag(cmd, @"press") cmd:cmd];
    } else if ([op isEqualToString:@"motion"]) {
        [page motion:cmd];
        [page scheduleApp:APP_BUSY];
    } else if ([op isEqualToString:@"scroll"]) {
        [page noteInput:cmd];
        [page scroll:cmd];
    } else if ([op isEqualToString:@"leave"]) {
        [page leave:cmd];
    } else if ([op isEqualToString:@"focus"]) {
        [page focus:flag(cmd, @"focused")];
        [page scheduleApp:APP_FRAME];
    }
}

static void command(NSData *line) {
    NSDictionary *cmd = [NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
    if (![cmd isKindOfClass:NSDictionary.class] || ![cmd[@"id"] isKindOfClass:NSNumber.class] ||
        ![cmd[@"op"] isKindOfClass:NSString.class])
        return;
    NSNumber *key = cmd[@"id"];
    if ([key doubleValue] < 0 || [key doubleValue] != floor([key doubleValue]))
        return;
    uint64_t ident = key.unsignedLongLongValue;
    NSString *op = cmd[@"op"];
    Page *page = pages[@(ident)];
    if ([op isEqualToString:@"remove"]) {
        [page remove];
        [pages removeObjectForKey:@(ident)];
    } else if ([op isEqualToString:@"load"] || [op isEqualToString:@"resize"] || [op isEqualToString:@"app"]) {
        int width = number(cmd, @"width"), height = number(cmd, @"height");
        if (width <= 0 || height <= 0 || (int64_t)width * height > MAX_PIXELS) {
            text_event(ident, @"error", @"\"WebKit viewport exceeds its size limit\"");
            return;
        }
        double scale = real(cmd, @"scale");
        scale = isfinite(scale) ? scale : 1;
        if ([op isEqualToString:@"app"]) {
            NSString *url = cmd[@"url"], *scope = cmd[@"scope"];
            if (app_mode && !page && [url isKindOfClass:NSString.class] && [scope isKindOfClass:NSString.class] &&
                [url hasPrefix:scope] && [scope hasPrefix:@"http://127.0.0.1:"])
                load_app(ident, url, scope, width, height, scale, flag(cmd, @"dark"));
        } else if (page && page.app) {
            if (!page.stopped && (page.width != width || page.height != height || page.scale != scale))
                [page resizeApp:width height:height scale:scale];
        } else if ([op isEqualToString:@"load"]) {
            NSString *html = cmd[@"html"];
            if (!app_mode && [html isKindOfClass:NSString.class]) {
                [page remove];
                load_page(ident, html, width, height);
            }
        } else if (page && !page.stopped && (page.width != width || page.height != height)) {
            [page resize:width height:height];
        }
    } else if (page && page.app) {
        if (!page.stopped)
            app_command(page, op, cmd);
    } else if ([op isEqualToString:@"key"] && page && !page.stopped) {
        key_event(page, cmd);
    } else if ([op isEqualToString:@"click"] && page && !page.stopped) {
        int x = number(cmd, @"x"), y = number(cmd, @"y");
        if (x >= 0 && y >= 0 && x < page.width && y < page.height) {
            [page focus:YES];
            NSPoint at = [page point:x y:y];
            [page.view mouseDown:[page mouse:NSEventTypeLeftMouseDown at:at flags:0 clicks:1]];
            [page.view mouseUp:[page mouse:NSEventTypeLeftMouseUp at:at flags:0 clicks:1]];
            [page schedule];
        }
    }
}

// Report content reaches nothing but its own document: the policy covers fetches, this covers the rest.
static BOOL compile_rules(void) {
    NSString *json = @"[{\"trigger\":{\"url-filter\":\".*\"},\"action\":{\"type\":\"block\"}},"
                     @"{\"trigger\":{\"url-filter\":\"^about:\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
                     @"{\"trigger\":{\"url-filter\":\"^data:\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
                     @"{\"trigger\":{\"url-filter\":\"^blob:\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
                     @"{\"trigger\":{\"url-filter\":\"^trame-doc:\"},\"action\":{\"type\":\"ignore-previous-rules\"}}]";
    NSString *path = [NSTemporaryDirectory() stringByAppendingPathComponent:@"trame-webview-rules-XXXXXX"];
    char *buffer = strdup(path.fileSystemRepresentation);
    if (!buffer || !mkdtemp(buffer)) {
        free(buffer);
        return NO;
    }
    NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:buffer] isDirectory:YES];
    free(buffer);
    WKContentRuleListStore *rule_store = [WKContentRuleListStore storeWithURL:url];
    __block BOOL done = NO;
    [rule_store compileContentRuleListForIdentifier:@"report"
                             encodedContentRuleList:json
                                  completionHandler:^(WKContentRuleList *list, NSError *error) {
                                    if (error)
                                        fprintf(stderr, "WebKit content rules: %s\n",
                                                error.localizedDescription.UTF8String);
                                    rules = list;
                                    done = YES;
                                  }];
    while (!done)
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
    // the compiled list stays mapped
    [NSFileManager.defaultManager removeItemAtURL:url error:nil];
    return rules != nil;
}

// The host's temporary copy goes once AppKit has launched: removing it earlier crashes the launch.
static void remove_own_copy(void) {
    NSString *path = NSBundle.mainBundle.executablePath.stringByResolvingSymlinksInPath;
    NSString *dir = path.stringByDeletingLastPathComponent;
    if ([dir.lastPathComponent hasPrefix:@"trame-webview-"] && unlink(path.fileSystemRepresentation) == 0)
        rmdir(dir.fileSystemRepresentation);
}

int main(int argc, char **argv) {
    @autoreleasepool {
        app_mode = argc > 1 && strcmp(argv[1], "--app") == 0;
        perf = getenv("TRAME_DESKTOP_TRACE_PERF") != NULL;
        perf_mark(@"helper_start");
        output = fdopen(fcntl(STDOUT_FILENO, F_DUPFD_CLOEXEC, 3), "wb");
        if (!output || dup2(STDERR_FILENO, STDOUT_FILENO) < 0)
            return 1;
        [NSApplication sharedApplication];
        // no Dock icon, menu bar or activation
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        store = [WKWebsiteDataStore nonPersistentDataStore];
        app_world = [WKContentWorld worldWithName:@"trame"];
        documents = [Documents new];
        pages = [NSMutableDictionary dictionary];
        if (!app_mode && !compile_rules())
            return 1;
        perf_mark(@"helper_ready_to_load");
        NSMutableData *buffer = [NSMutableData data];
        dispatch_source_t input =
            dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, dispatch_get_main_queue());
        dispatch_source_set_event_handler(input, ^{
          char chunk[32768];
          ssize_t count = read(STDIN_FILENO, chunk, sizeof(chunk));
          if (count < 0 && (errno == EINTR || errno == EAGAIN))
              return;
          if (count <= 0 || buffer.length + (size_t)count > MAX_COMMAND)
              exit(0);
          const char *start = chunk, *end = chunk + count, *newline;
          while ((newline = memchr(start, '\n', (size_t)(end - start)))) {
              [buffer appendBytes:start length:(size_t)(newline - start)];
              @autoreleasepool {
                  command(buffer);
              }
              buffer.length = 0;
              start = newline + 1;
          }
          [buffer appendBytes:start length:(size_t)(end - start)];
        });
        dispatch_resume(input);
        dispatch_async(dispatch_get_main_queue(), ^{
          remove_own_copy();
        });
        [NSApp run];
    }
    return 0;
}
