package com.eightitcafe.printagent.ui

import android.annotation.SuppressLint
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import com.eightitcafe.printagent.data.AppPreferences
import com.eightitcafe.printagent.gateway.GatewayForegroundService

/**
 * Embedded full-screen POS Terminal WebView pointing exclusively to the local Android
 * Ktor gateway (http://127.0.0.1:<port>) so the cashier operates 100% offline.
 */
class PosWebViewActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var prefs: AppPreferences

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AppPreferences(this)

        // Ensure local gateway service is running before loading local origin
        if (!GatewayForegroundService.isRunning) {
            val svcIntent = Intent(this, GatewayForegroundService::class.java).apply {
                action = GatewayForegroundService.ACTION_START
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(svcIntent) else startService(svcIntent)
        }

        val root = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            layoutParams = android.widget.LinearLayout.LayoutParams(
                android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
                android.widget.LinearLayout.LayoutParams.MATCH_PARENT
            )
        }

        val bar = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.HORIZONTAL
            setBackgroundColor(android.graphics.Color.parseColor("#174D38"))
            setPadding(24, 14, 24, 14)
        }
        val title = TextView(this).apply {
            text = "8it Cafe Local POS"
            setTextColor(android.graphics.Color.WHITE)
            textSize = 15f
            layoutParams = android.widget.LinearLayout.LayoutParams(0, android.widget.LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val btnDash = Button(this).apply {
            text = "Gateway"
            setOnClickListener { finish() }
        }
        val btnReload = Button(this).apply {
            text = "Reload"
            setOnClickListener { webView.reload() }
        }
        bar.addView(title)
        bar.addView(btnReload)
        bar.addView(btnDash)

        val localOrigin = "http://127.0.0.1:${prefs.gatewayPort}"
        webView = WebView(this).apply {
            layoutParams = android.widget.LinearLayout.LayoutParams(
                android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val url = request?.url?.toString() ?: return false
                    // Keep navigation pinned to local loopback gateway
                    return !url.startsWith(localOrigin)
                }
            }
            loadUrl(localOrigin)
        }

        root.addView(bar)
        root.addView(webView)
        setContentView(root)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack() else finish()
            }
        })
    }

    override fun onDestroy() {
        webView.destroy()
        super.onDestroy()
    }
}
