package com.antigravity.pad;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Message;
import android.provider.MediaStore;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

public class MainActivity extends Activity {
    private static final int FILE_CHOOSER_REQ = 1001;
    private static final int BG_COLOR = 0xFF131314;
    private static final String PREFS_NAME = "agy_pad_prefs";
    private static final String KEY_MODE = "mode";
    private static final String MODE_PC = "pc";
    private static final String MODE_LOCAL = "local";
    private static final String MODE_CLOUD = "cloud";

    private static final String LAUNCHER_LOCAL_API = "http://127.0.0.1:4401/api/status";
    private static final String LAUNCHER_PC_API = "http://127.0.0.1:4401/api/pc-status";
    private static final String LAUNCHER_SYNC_API = "http://127.0.0.1:4401/api/sync";
    private static final String LAUNCHER_RUNTIME_API = "http://127.0.0.1:4401/api/runtime-info";
    private static final String LAUNCHER_PAIR_API = "http://127.0.0.1:4401/api/pair";
    private static final String LAUNCHER_ZH_JS = "http://127.0.0.1:4401/zh-inject.js";
    private static final String CLOUD_URL = "https://antigravity.google";

    private FrameLayout rootLayout;
    private WebView webView;
    private TextView modePill;
    private ValueCallback<Uri[]> filePathCallback;
    private volatile boolean isConnecting = false;
    private volatile int connectSeq = 0;
    private volatile String zhInjectJs = null;
    private String currentMode = MODE_PC;

    private class PadBridge {
        @JavascriptInterface
        public void switchMode(final String targetMode) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    String url = webView != null ? webView.getUrl() : null;
                    if (url != null && !url.startsWith("http://127.0.0.1:4401/")) return;
                    if (MODE_LOCAL.equals(targetMode) || MODE_PC.equals(targetMode) || MODE_CLOUD.equals(targetMode)) {
                        saveAndSwitchMode(targetMode);
                    }
                }
            });
        }

        @JavascriptInterface
        public void retry() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    String url = webView != null ? webView.getUrl() : null;
                    if (url != null && !url.startsWith("http://127.0.0.1:4401/")) return;
                    connectCurrentMode();
                }
            });
        }

        @JavascriptInterface
        public void openPairDialog() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    String url = webView != null ? webView.getUrl() : null;
                    if (url != null && !url.startsWith("http://127.0.0.1:4401/")) return;
                    showPairingDialog();
                }
            });
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        WebView.setWebContentsDebuggingEnabled(true);

        Window window = getWindow();
        window.setStatusBarColor(BG_COLOR);
        window.setNavigationBarColor(BG_COLOR);

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(BG_COLOR);
        rootLayout.setFitsSystemWindows(true);

        webView = new WebView(this);
        webView.setBackgroundColor(BG_COLOR);
        rootLayout.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));

        createModePill();
        rootLayout.addView(modePill);
        setContentView(rootLayout);

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        currentMode = normalizeMode(prefs.getString(KEY_MODE, MODE_PC));
        updateModePillLabel();

        configureWebView();
        handleIncomingIntent(getIntent(), true);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent, false);
    }

    private void handleIncomingIntent(Intent intent, boolean connectOnNoExtra) {
        if (intent != null) {
            Uri data = intent.getData();
            if (data != null && "agypad".equalsIgnoreCase(data.getScheme()) && "pair".equalsIgnoreCase(data.getHost())) {
                showSplash("正在应用扫码配对信息...");
                pairWithInput(null, data.toString());
                return;
            }
            String intentMode = intent.getStringExtra("mode");
            if (intentMode != null) {
                saveAndSwitchMode(normalizeMode(intentMode));
                return;
            }
        }
        if (connectOnNoExtra) {
            connectCurrentMode();
        }
    }

    private String normalizeMode(String raw) {
        if (MODE_LOCAL.equals(raw)) return MODE_LOCAL;
        if (MODE_CLOUD.equals(raw)) return MODE_CLOUD;
        return MODE_PC;
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    private void createModePill() {
        modePill = new TextView(this);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM | Gravity.START
        );
        lp.leftMargin = dp(14);
        lp.bottomMargin = dp(52);
        modePill.setLayoutParams(lp);

        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(18));
        bg.setColor(0xD91E1F22);
        bg.setStroke(dp(1), 0x668AB4F8);
        modePill.setBackground(bg);

        modePill.setPadding(dp(12), dp(6), dp(12), dp(6));
        modePill.setTextColor(0xFFE8EAED);
        modePill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        modePill.setElevation(dp(8));

        modePill.setOnTouchListener(new View.OnTouchListener() {
            private float downRawX;
            private float downRawY;
            private float startX;
            private float startY;
            private boolean dragged;

            @Override
            public boolean onTouch(View v, MotionEvent ev) {
                int action = ev.getActionMasked();
                if (action == MotionEvent.ACTION_DOWN) {
                    downRawX = ev.getRawX();
                    downRawY = ev.getRawY();
                    startX = v.getX();
                    startY = v.getY();
                    dragged = false;
                    return true;
                } else if (action == MotionEvent.ACTION_MOVE) {
                    float dx = ev.getRawX() - downRawX;
                    float dy = ev.getRawY() - downRawY;
                    if (!dragged && Math.hypot(dx, dy) > dp(10)) {
                        dragged = true;
                    }
                    if (dragged) {
                        float maxX = Math.max(0, rootLayout.getWidth() - v.getWidth());
                        float maxY = Math.max(0, rootLayout.getHeight() - v.getHeight());
                        v.setX(Math.max(0f, Math.min(maxX, startX + dx)));
                        v.setY(Math.max(0f, Math.min(maxY, startY + dy)));
                    }
                    return true;
                } else if (action == MotionEvent.ACTION_UP) {
                    if (!dragged) {
                        showModeDialog();
                    }
                    return true;
                }
                return false;
            }
        });
    }

    private void updateModePillLabel() {
        if (modePill == null) return;
        if (MODE_LOCAL.equals(currentMode)) {
            modePill.setText("📱 本地 ⇄");
        } else if (MODE_CLOUD.equals(currentMode)) {
            modePill.setText("☁️ 云端 ⇄");
        } else {
            modePill.setText("💻 电脑 ⇄");
        }
    }

    private void saveAndSwitchMode(String mode) {
        currentMode = normalizeMode(mode);
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putString(KEY_MODE, currentMode).apply();
        updateModePillLabel();
        connectCurrentMode();
    }

    private void showModeDialog() {
        String[] items = new String[]{
                "💻 远程连接电脑（同步电脑历史对话与项目）" + (MODE_PC.equals(currentMode) ? "  ✓" : ""),
                "📱 平板本地引擎（平板独立离线运行）" + (MODE_LOCAL.equals(currentMode) ? "  ✓" : ""),
                "☁️ 官方云端远程（antigravity.google）" + (MODE_CLOUD.equals(currentMode) ? "  ✓" : ""),
                "🔗 配对电脑 / 查看连接状态",
                "🔁 立即同步双端聊天记录",
                "🔄 刷新当前连接"
        };
        new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle("切换反重力运行模式")
                .setItems(items, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        if (which == 0) {
                            saveAndSwitchMode(MODE_PC);
                        } else if (which == 1) {
                            saveAndSwitchMode(MODE_LOCAL);
                        } else if (which == 2) {
                            saveAndSwitchMode(MODE_CLOUD);
                        } else if (which == 3) {
                            showPairingDialog();
                        } else if (which == 4) {
                            triggerManualSync();
                        } else if (which == 5) {
                            connectCurrentMode();
                        }
                    }
                })
                .show();
    }

    private void showPairingDialog() {
        LinearLayout container = new LinearLayout(this);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setPadding(dp(20), dp(12), dp(20), dp(8));

        final TextView statusText = new TextView(this);
        statusText.setText("正在读取本地守护状态...");
        statusText.setTextColor(0xFFBDC1C6);
        statusText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        statusText.setPadding(0, 0, 0, dp(12));
        container.addView(statusText);

        final EditText input = new EditText(this);
        input.setHint("输入 6 位数字配对码，或粘贴 agypad://pair?...");
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        input.setSingleLine(false);
        input.setMaxLines(3);
        container.addView(input);

        try {
            ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            if (cm != null && cm.hasPrimaryClip() && cm.getPrimaryClip() != null && cm.getPrimaryClip().getItemCount() > 0) {
                CharSequence clipText = cm.getPrimaryClip().getItemAt(0).coerceToText(this);
                if (clipText != null) {
                    String trimmed = clipText.toString().trim();
                    if (trimmed.startsWith("agypad://pair")) {
                        input.setText(trimmed);
                    }
                }
            }
        } catch (Exception ignored) {
        }

        new Thread(new Runnable() {
            @Override
            public void run() {
                String summary = "本地服务未响应（请确认 Termux 已启动 agy-launcher.py）";
                String raw = fetchText(LAUNCHER_RUNTIME_API);
                if (raw != null) {
                    try {
                        JSONObject j = new JSONObject(raw);
                        boolean isRoot = j.optBoolean("isRoot", false);
                        JSONObject pairing = j.optJSONObject("pairing");
                        boolean paired = pairing != null && pairing.optBoolean("paired", false);
                        String pcName = pairing != null ? pairing.optString("pairedPcName", "") : "";
                        String pcIp = pairing != null ? pairing.optString("pairedPcIp", "") : "";
                        int poolSize = pairing != null ? pairing.optInt("poolSize", 0) : 0;

                        JSONObject sync = j.optJSONObject("sync");
                        boolean pcOnline = sync != null && sync.optBoolean("pcOnline", false);
                        JSONObject lastSync = sync != null ? sync.optJSONObject("lastSync") : null;
                        int padCount = lastSync != null ? lastSync.optInt("padCount", 0) : 0;

                        String envLine = isRoot ? "运行环境：Root 增强模式（完整插件 CDP 支持）" : "运行环境：Termux 免 Root 兼容模式";
                        String pairLine = paired
                                ? ("已配对电脑：" + (pcName.isEmpty() ? "PC" : pcName) + (pcIp.isEmpty() ? "" : " (" + pcIp + ")"))
                                : "配对状态：尚未配对（请打开电脑控制台获取配对码或扫码）";
                        String linkLine = "连接与同步：" + (pcOnline ? "电脑在线" : "等待电脑上线")
                                + " · 连接池 " + poolSize + " · 已同步会话 " + padCount + " 条";
                        summary = envLine + "\n" + pairLine + "\n" + linkLine;
                    } catch (Exception ignored) {
                    }
                }
                final String finalSummary = summary;
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        statusText.setText(finalSummary);
                    }
                });
            }
        }).start();

        new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle("🔗 配对电脑与连接状态")
                .setView(container)
                .setPositiveButton("立即配对", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        String val = input.getText() != null ? input.getText().toString().trim() : "";
                        if (val.isEmpty()) {
                            Toast.makeText(MainActivity.this, "请输入 6 位配对码或粘贴配对链接", Toast.LENGTH_SHORT).show();
                            return;
                        }
                        if (val.startsWith("agypad://")) {
                            pairWithInput(null, val);
                        } else {
                            pairWithInput(val, null);
                        }
                    }
                })
                .setNeutralButton("📷 相机扫码", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        try {
                            Toast.makeText(MainActivity.this, "请用系统相机扫描电脑屏幕上的二维码，点击识别提示即可完成配对", Toast.LENGTH_LONG).show();
                            Intent cam = new Intent(MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA);
                            startActivity(cam);
                        } catch (Exception e) {
                            Toast.makeText(MainActivity.this, "无法调起系统相机，请使用 6 位配对码或复制链接配对", Toast.LENGTH_LONG).show();
                        }
                    }
                })
                .setNegativeButton("关闭", null)
                .show();
    }

    private void pairWithInput(final String pin, final String uri) {
        Toast.makeText(this, "正在配对电脑...", Toast.LENGTH_SHORT).show();
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject reqBody = new JSONObject();
                    if (uri != null && !uri.isEmpty()) {
                        reqBody.put("uri", uri);
                    } else {
                        reqBody.put("pin", pin == null ? "" : pin);
                    }
                    final JSONObject res = postJson(LAUNCHER_PAIR_API, reqBody, 10000);
                    final boolean ok = res != null && res.optBoolean("ok", false);
                    final String pcName = res != null ? res.optString("pcName", "PC") : "PC";
                    final String err = res != null ? res.optString("error", "配对失败") : "本地服务未响应";
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            if (ok) {
                                Toast.makeText(MainActivity.this, "✅ 配对成功：" + pcName + "，正在连接...", Toast.LENGTH_LONG).show();
                                saveAndSwitchMode(MODE_PC);
                            } else {
                                Toast.makeText(MainActivity.this, "配对失败：" + err, Toast.LENGTH_LONG).show();
                            }
                        }
                    });
                } catch (final Exception e) {
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            Toast.makeText(MainActivity.this, "配对失败：" + e.getMessage(), Toast.LENGTH_LONG).show();
                        }
                    });
                }
            }
        }).start();
    }

    private void triggerManualSync() {
        Toast.makeText(this, "正在同步双端聊天记录...", Toast.LENGTH_SHORT).show();
        new Thread(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection conn = null;
                try {
                    URL url = new URL(LAUNCHER_SYNC_API);
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setConnectTimeout(2000);
                    conn.setReadTimeout(45000);
                    conn.setRequestMethod("GET");
                    int code = conn.getResponseCode();
                    BufferedReader br = new BufferedReader(new InputStreamReader(
                            code >= 400 ? conn.getErrorStream() : conn.getInputStream(), "UTF-8"));
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = br.readLine()) != null) {
                        sb.append(line);
                    }
                    br.close();
                    final JSONObject json = new JSONObject(sb.toString());
                    final boolean ok = json.optBoolean("ok", false);
                    final int pulled = json.optInt("pulledCount", 0);
                    final int pushed = json.optInt("pushedCount", 0);
                    final boolean reloaded = json.optBoolean("hubReloaded", false);
                    final String err = json.optString("error", "同步失败");
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            if (ok) {
                                Toast.makeText(
                                        MainActivity.this,
                                        "双端同步完成：电脑→平板 " + pulled + " 条，平板→电脑 " + pushed + " 条",
                                        Toast.LENGTH_LONG
                                ).show();
                                if (MODE_LOCAL.equals(currentMode) && (pulled > 0 || reloaded)) {
                                    connectCurrentMode();
                                }
                            } else {
                                Toast.makeText(MainActivity.this, "同步失败：" + err, Toast.LENGTH_LONG).show();
                            }
                        }
                    });
                } catch (final Exception e) {
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            Toast.makeText(MainActivity.this, "同步失败：" + e.getMessage(), Toast.LENGTH_LONG).show();
                        }
                    });
                } finally {
                    if (conn != null) conn.disconnect();
                }
            }
        }).start();
    }

    private void configureWebView() {
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setAllowFileAccess(true);
        ws.setAllowContentAccess(true);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        ws.setSupportMultipleWindows(true);
        ws.setJavaScriptCanOpenWindowsAutomatically(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);

        String ua = ws.getUserAgentString();
        if (ua != null) {
            ws.setUserAgentString(ua.replace("; wv", ""));
        }

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(webView, true);

        webView.addJavascriptInterface(new PadBridge(), "AgyPad");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUri(request.getUrl());
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                injectChineseIfNeeded(view, url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                injectChineseIfNeeded(view, url);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame() && !isConnecting) {
                    Uri u = request.getUrl();
                    if (u != null && ("localhost".equalsIgnoreCase(u.getHost()) || "127.0.0.1".equals(u.getHost()))
                            && (u.getPort() == 4400 || u.getPort() == 4402)) {
                        connectCurrentMode();
                    }
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                WebView temp = new WebView(MainActivity.this);
                temp.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        Uri uri = req.getUrl();
                        if (isInAppUrl(uri)) {
                            webView.loadUrl(uri.toString());
                        } else {
                            openExternal(uri);
                        }
                        v.destroy();
                        return true;
                    }
                });
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(temp);
                resultMsg.sendToTarget();
                return true;
            }

            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;

                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(Intent.createChooser(intent, "选择文件"), FILE_CHOOSER_REQ);
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
                return true;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                Uri origin = request.getOrigin();
                if (origin != null && isInAppUrl(origin)) {
                    request.grant(request.getResources());
                } else {
                    request.deny();
                }
            }
        });
    }

    private void injectChineseIfNeeded(WebView view, String url) {
        if (view == null || url == null) return;
        if ((url.startsWith("http://localhost:4400")
                || url.startsWith("http://127.0.0.1:4400")
                || url.startsWith("http://localhost:4402")
                || url.startsWith("http://127.0.0.1:4402")
                || url.startsWith(CLOUD_URL))
                && zhInjectJs != null && !zhInjectJs.isEmpty()) {
            view.evaluateJavascript(zhInjectJs, null);
        }
    }

    private boolean isInAppUrl(Uri uri) {
        if (uri == null) return false;
        String host = uri.getHost();
        if (host == null) return false;
        String lower = host.toLowerCase();
        return "localhost".equals(lower)
                || "127.0.0.1".equals(lower)
                || "antigravity.google".equals(lower)
                || lower.endsWith(".antigravity.google");
    }

    private boolean handleUri(Uri uri) {
        if (uri == null) return false;
        if (isInAppUrl(uri)) {
            return false;
        }
        openExternal(uri);
        return true;
    }

    private void openExternal(Uri uri) {
        if (uri == null) return;
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            startActivity(intent);
        } catch (Exception ignored) {
        }
    }

    private String fetchText(String urlStr) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(2000);
            conn.setReadTimeout(5000);
            conn.setRequestMethod("GET");
            if (conn.getResponseCode() != 200) {
                return null;
            }
            InputStream is = conn.getInputStream();
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) != -1) {
                baos.write(buf, 0, n);
            }
            is.close();
            return baos.toString("UTF-8");
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private JSONObject postJson(String urlStr, JSONObject bodyObj, int readTimeoutMs) {
        HttpURLConnection conn = null;
        try {
            byte[] payload = bodyObj.toString().getBytes("UTF-8");
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(2500);
            conn.setReadTimeout(readTimeoutMs);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("Content-Length", String.valueOf(payload.length));
            OutputStream os = conn.getOutputStream();
            os.write(payload);
            os.close();
            int code = conn.getResponseCode();
            InputStream stream = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (stream == null) return null;
            BufferedReader br = new BufferedReader(new InputStreamReader(stream, "UTF-8"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) {
                sb.append(line);
            }
            br.close();
            return new JSONObject(sb.toString());
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void ensureZhInjectLoaded() {
        if (zhInjectJs == null || zhInjectJs.isEmpty()) {
            String js = fetchText(LAUNCHER_ZH_JS);
            if (js != null && !js.isEmpty()) {
                zhInjectJs = js;
            }
        }
    }

    private void showSplash(String message) {
        String html = "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<style>html,body{margin:0;height:100%;background:#131314;color:#e3e3e3;"
                + "font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;}"
                + ".box{text-align:center}.spin{width:38px;height:38px;margin:0 auto 18px;"
                + "border:3px solid #2b2c2f;border-top-color:#8ab4f8;border-radius:50%;"
                + "animation:s .9s linear infinite}@keyframes s{to{transform:rotate(360deg)}}"
                + ".t{font-size:16px;font-weight:500;letter-spacing:.3px}"
                + ".s{margin-top:8px;font-size:12px;color:#9aa0a6}</style></head><body>"
                + "<div class='box'><div class='spin'></div>"
                + "<div class='t'>" + message + "</div>"
                + "<div class='s'>AntigravityPad</div></div></body></html>";
        webView.loadDataWithBaseURL("http://127.0.0.1:4401/", html, "text/html", "utf-8", null);
    }

    private void showRetryError(final String mode, final String detail) {
        String safeDetail = detail == null ? "" : detail.replace("<", "&lt;").replace(">", "&gt;");
        boolean isPc = MODE_PC.equals(mode);
        String title = isPc ? "暂未连上电脑端 Antigravity" : "本地引擎尚未响应";
        String retryText = isPc ? "重试连接电脑" : "重试连接";
        String pairBtn = isPc
                ? "<button class='alt' onclick=\"window.AgyPad.openPairDialog()\">🔗 配对电脑</button>"
                : "";
        String altBtn = isPc
                ? "<button class='alt' onclick=\"window.AgyPad.switchMode('local')\">切换到平板本地引擎</button>"
                : "<button class='alt' onclick=\"window.AgyPad.switchMode('pc')\">尝试连接电脑端</button>";
        String html = "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<style>html,body{margin:0;height:100%;background:#131314;color:#e3e3e3;"
                + "font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;}"
                + ".box{max-width:460px;text-align:center}.t{font-size:18px;font-weight:600;margin-bottom:10px}"
                + ".s{font-size:13px;color:#9aa0a6;margin-bottom:22px;word-break:break-word;line-height:1.5}"
                + ".btns{display:flex;gap:10px;justify-content:center;flex-wrap:wrap}"
                + "button{background:#8ab4f8;color:#131314;border:none;border-radius:20px;padding:10px 20px;"
                + "font-size:14px;font-weight:600}"
                + "button.alt{background:#2b2c2f;color:#e3e3e3;border:1px solid #444746}</style></head><body>"
                + "<div class='box'><div class='t'>" + title + "</div>"
                + "<div class='s'>" + safeDetail + "</div>"
                + "<div class='btns'>"
                + "<button onclick=\"window.AgyPad.retry()\">" + retryText + "</button>"
                + pairBtn
                + altBtn
                + "</div></div></body></html>";
        webView.loadDataWithBaseURL("http://127.0.0.1:4401/", html, "text/html", "utf-8", null);
    }

    private void connectCurrentMode() {
        if (MODE_CLOUD.equals(currentMode)) {
            final int mySeq = ++connectSeq;
            isConnecting = true;
            showSplash("正在加载官方云端控制台...");
            new Thread(new Runnable() {
                @Override
                public void run() {
                    ensureZhInjectLoaded();
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            if (mySeq != connectSeq) return;
                            isConnecting = false;
                            webView.loadUrl(CLOUD_URL);
                        }
                    });
                }
            }).start();
            return;
        }
        if (MODE_LOCAL.equals(currentMode)) {
            connectApiEndpoint(MODE_LOCAL, LAUNCHER_LOCAL_API, "正在启动平板本地引擎...", 25);
        } else {
            connectApiEndpoint(MODE_PC, LAUNCHER_PC_API, "正在连接电脑端 Antigravity...", 6);
        }
    }

    private void connectApiEndpoint(final String mode, final String apiEndpoint, final String splashMsg, final int maxAttempts) {
        final int mySeq = ++connectSeq;
        isConnecting = true;
        showSplash(splashMsg);

        new Thread(new Runnable() {
            @Override
            public void run() {
                String lastError = "无法连接到本地守护服务 127.0.0.1:4401（请先在 Termux 启动 agypad）";
                for (int i = 0; i < maxAttempts; i++) {
                    if (mySeq != connectSeq) return;
                    ensureZhInjectLoaded();

                    HttpURLConnection conn = null;
                    try {
                        URL url = new URL(apiEndpoint);
                        conn = (HttpURLConnection) url.openConnection();
                        conn.setConnectTimeout(1500);
                        conn.setReadTimeout(16000);
                        conn.setRequestMethod("GET");
                        int code = conn.getResponseCode();
                        BufferedReader br = new BufferedReader(new InputStreamReader(
                                code >= 400 ? conn.getErrorStream() : conn.getInputStream(), "UTF-8"));
                        StringBuilder sb = new StringBuilder();
                        String line;
                        while ((line = br.readLine()) != null) {
                            sb.append(line);
                        }
                        br.close();
                        JSONObject json = new JSONObject(sb.toString());
                        if (json.optBoolean("ok", false)) {
                            final String hubUrl = json.getString("url");
                            runOnUiThread(new Runnable() {
                                @Override
                                public void run() {
                                    if (mySeq != connectSeq) return;
                                    isConnecting = false;
                                    webView.loadUrl(hubUrl);
                                }
                            });
                            return;
                        }
                        lastError = json.optString("error", lastError);
                        if (json.optBoolean("unpaired", false)) {
                            break;
                        }
                    } catch (Exception e) {
                        lastError = e.getMessage();
                    } finally {
                        if (conn != null) conn.disconnect();
                    }
                    try {
                        Thread.sleep(600);
                    } catch (InterruptedException ignored) {
                        break;
                    }
                }
                final String errFinal = lastError;
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        if (mySeq != connectSeq) return;
                        isConnecting = false;
                        showRetryError(mode, errFinal);
                    }
                });
            }
        }).start();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQ) {
            if (filePathCallback == null) return;
            Uri[] results = null;
            if (resultCode == Activity.RESULT_OK && data != null) {
                ClipData clip = data.getClipData();
                if (clip != null && clip.getItemCount() > 0) {
                    results = new Uri[clip.getItemCount()];
                    for (int i = 0; i < clip.getItemCount(); i++) {
                        results[i] = clip.getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        String cur = webView != null ? webView.getUrl() : null;
        if (webView != null && webView.canGoBack() && cur != null
                && (cur.startsWith("http://localhost:4400")
                || cur.startsWith("http://localhost:4402")
                || cur.startsWith(CLOUD_URL))) {
            webView.goBack();
        } else {
            moveTaskToBack(true);
        }
    }
}
