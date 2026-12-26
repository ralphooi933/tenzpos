package com.tenzpos.counter;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Local plugins (in this app, not from npm) are registered before the bridge starts.
        registerPlugin(UsbPrinterPlugin.class);
        registerPlugin(SystemPrintPlugin.class);
        registerPlugin(TenzBackupPlugin.class);
        registerPlugin(TextReaderPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
