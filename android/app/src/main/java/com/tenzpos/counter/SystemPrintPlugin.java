package com.tenzpos.counter;

import android.content.Context;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;
import android.print.PageRange;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintManager;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Printing through Android's own print screen, for office and home printers that do not speak ESC/POS. A call resolves
 * when that screen is closed, printed or not: Android does not say whether paper came out.
 */
@CapacitorPlugin(name = "SystemPrint")
public class SystemPrintPlugin extends Plugin {

    /** The page being printed, held until Android has finished reading it. */
    private WebView page;

    /** Prints `html` (the app's own slip page; scripts stay off) on the chosen paper. */
    @PluginMethod
    public void printHtml(PluginCall call) {
        String html = call.getString("html");
        if (html == null) {
            call.reject("Nothing to print", "FAILED");
            return;
        }
        getActivity().runOnUiThread(() -> {
            WebView view = new WebView(getActivity());
            view.setWebViewClient(new WebViewClient() {
                private boolean started;

                @Override
                public void onPageFinished(WebView v, String url) {
                    if (started) return;
                    started = true;
                    print(call, v);
                }
            });
            page = view;
            view.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
        });
    }

    /** Prints the screen the app is showing, with its print styles (the back office's reports). */
    @PluginMethod
    public void printPage(PluginCall call) {
        getActivity().runOnUiThread(() -> print(call, getBridge().getWebView()));
    }

    private void print(PluginCall call, WebView view) {
        String name = call.getString("name", "TenzPOS");
        String paper = call.getString("paper", "a4");
        PrintAttributes.MediaSize size = "a5".equals(paper) ? PrintAttributes.MediaSize.ISO_A5
                : "letter".equals(paper) ? PrintAttributes.MediaSize.NA_LETTER
                : PrintAttributes.MediaSize.ISO_A4;
        try {
            PrintManager manager = (PrintManager) getActivity().getSystemService(Context.PRINT_SERVICE);
            PrintDocumentAdapter inner = view.createPrintDocumentAdapter(name);
            PrintDocumentAdapter adapter = new PrintDocumentAdapter() {
                @Override
                public void onStart() {
                    inner.onStart();
                }

                @Override
                public void onLayout(PrintAttributes before, PrintAttributes after, CancellationSignal cancel,
                                     LayoutResultCallback callback, Bundle extras) {
                    inner.onLayout(before, after, cancel, callback, extras);
                }

                @Override
                public void onWrite(PageRange[] pages, ParcelFileDescriptor destination, CancellationSignal cancel,
                                    WriteResultCallback callback) {
                    inner.onWrite(pages, destination, cancel, callback);
                }

                @Override
                public void onFinish() {
                    inner.onFinish();
                    if (page == view) page = null;
                    call.resolve();
                }
            };
            manager.print(name, adapter, new PrintAttributes.Builder().setMediaSize(size).build());
        } catch (RuntimeException e) {
            call.reject("Android could not open the print screen", "FAILED", e);
        }
    }
}
