package com.tenzpos.counter;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.os.SystemClock;
import android.util.Base64;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Raw bytes to a USB receipt printer (USB host). The TypeScript side (src/counter/printing/usb.ts) decides what to send
 * and in what chunks; this only finds the device, asks Android's permission and does bulk transfers, one link at a time.
 */
@CapacitorPlugin(name = "UsbPrinter")
public class UsbPrinterPlugin extends Plugin {

    private static final String ACTION_PERMISSION = "com.tenzpos.counter.USB_PERMISSION";
    /** The most one bulkTransfer call takes before Android 9. */
    private static final int MAX_TRANSFER = 16384;

    /** USB work blocks, so it must not run on the thread all plugins share. */
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private UsbDeviceConnection connection;
    private UsbInterface claimed;
    private UsbEndpoint out;
    private String openName;

    private UsbManager manager() {
        return (UsbManager) getContext().getSystemService(Context.USB_SERVICE);
    }

    /**
     * The interface to print through: a printer-class one. With `allowVendor` (the owner chose this device knowing what it
     * is), also a maker-specific one, as some cheap receipt printers report, on a device that is nothing else. Never
     * storage, a keyboard, a phone, sound, video or a radio. Null: not one to write to.
     */
    private static UsbInterface printerInterface(UsbDevice d, boolean allowVendor) {
        UsbInterface vendor = null;
        boolean somethingElse = false;
        for (int i = 0; i < d.getInterfaceCount(); i++) {
            UsbInterface f = d.getInterface(i);
            int cls = f.getInterfaceClass();
            if (cls == UsbConstants.USB_CLASS_PRINTER && bulkOut(f) != null) return f;
            if (cls != UsbConstants.USB_CLASS_VENDOR_SPEC) somethingElse = true;
            else if (vendor == null && bulkOut(f) != null) vendor = f;
        }
        return allowVendor && !somethingElse ? vendor : null;
    }

    private static UsbEndpoint bulkOut(UsbInterface f) {
        for (int i = 0; i < f.getEndpointCount(); i++) {
            UsbEndpoint e = f.getEndpoint(i);
            if (e.getType() == UsbConstants.USB_ENDPOINT_XFER_BULK && e.getDirection() == UsbConstants.USB_DIR_OUT) return e;
        }
        return null;
    }

    /** Null when the device has none, or Android will not say before permission is given (Android 10+). */
    private static String serialOf(UsbDevice d) {
        try {
            return d.getSerialNumber();
        } catch (SecurityException e) {
            return null;
        }
    }

    /**
     * The saved printer among the attached devices. Vendor and product id identify it; the serial number only chooses
     * between two of the same model, so a printer swapped for another of its model keeps working.
     */
    private UsbDevice find(PluginCall call) {
        Integer vendorId = call.getInt("vendorId");
        Integer productId = call.getInt("productId");
        if (vendorId == null || productId == null) return null;
        String serial = call.getString("serialNumber");
        boolean vendor = Boolean.TRUE.equals(call.getBoolean("vendor", false));
        List<UsbDevice> same = new ArrayList<>();
        for (UsbDevice d : manager().getDeviceList().values()) {
            if (d.getVendorId() == vendorId && d.getProductId() == productId && printerInterface(d, vendor) != null) same.add(d);
        }
        if (same.isEmpty()) return null;
        if (serial != null) {
            for (UsbDevice d : same) if (serial.equals(serialOf(d))) return d;
        }
        // Otherwise one Android already allows, so a second unit of the model does not bring up the question for nothing.
        for (UsbDevice d : same) if (manager().hasPermission(d)) return d;
        return same.get(0);
    }

    @PluginMethod
    public void list(PluginCall call) {
        UsbManager m = manager();
        if (m == null) {
            call.reject("This tablet has no USB host support", "UNSUPPORTED");
            return;
        }
        JSArray devices = new JSArray();
        for (UsbDevice d : m.getDeviceList().values()) {
            // Maker-specific ones are listed as "not a printer", for the owner to choose knowingly.
            UsbInterface f = printerInterface(d, true);
            if (f == null) continue;
            JSObject o = new JSObject();
            o.put("vendorId", d.getVendorId());
            o.put("productId", d.getProductId());
            String serial = serialOf(d);
            if (serial != null) o.put("serialNumber", serial);
            o.put("name", d.getProductName() == null ? "" : d.getProductName());
            o.put("manufacturer", d.getManufacturerName() == null ? "" : d.getManufacturerName());
            o.put("printer", f.getInterfaceClass() == UsbConstants.USB_CLASS_PRINTER);
            devices.put(o);
        }
        JSObject result = new JSObject();
        result.put("devices", devices);
        call.resolve(result);
    }

    private void answer(PluginCall call, UsbDevice d, boolean granted) {
        JSObject result = new JSObject();
        result.put("granted", granted);
        String serial = granted ? serialOf(d) : null;
        if (serial != null) result.put("serialNumber", serial);
        call.resolve(result);
    }

    /** Answers at once when Android already allows the app to use the device, else shows Android's question. */
    @PluginMethod
    public void requestPermission(PluginCall call) {
        UsbManager m = manager();
        if (m == null) {
            call.reject("This tablet has no USB host support", "UNSUPPORTED");
            return;
        }
        UsbDevice d = find(call);
        if (d == null) {
            call.reject("The USB printer is not plugged in", "NOT_FOUND");
            return;
        }
        if (m.hasPermission(d)) {
            answer(call, d, true);
            return;
        }
        Context context = getContext();
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent intent) {
                context.unregisterReceiver(this);
                answer(call, d, m.hasPermission(d));
            }
        };
        ContextCompat.registerReceiver(context, receiver, new IntentFilter(ACTION_PERMISSION), ContextCompat.RECEIVER_NOT_EXPORTED);
        // Mutable so Android can add its answer; limited to this app, as Android 14 requires for that.
        int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0;
        Intent reply = new Intent(ACTION_PERMISSION).setPackage(context.getPackageName());
        m.requestPermission(d, PendingIntent.getBroadcast(context, 0, reply, flags));
    }

    @PluginMethod
    public void open(PluginCall call) {
        io.execute(() -> {
            release();
            UsbManager m = manager();
            UsbDevice d = m == null ? null : find(call);
            if (d == null) {
                call.reject("The USB printer is not plugged in", "NOT_FOUND");
                return;
            }
            if (!m.hasPermission(d)) {
                call.reject("USB permission was not given", "PERMISSION_DENIED");
                return;
            }
            UsbInterface f = printerInterface(d, Boolean.TRUE.equals(call.getBoolean("vendor", false)));
            UsbDeviceConnection c = m.openDevice(d);
            if (f == null || c == null || !c.claimInterface(f, true)) {
                if (c != null) c.close();
                call.reject("Could not open the USB printer", "OPEN_FAILED");
                return;
            }
            connection = c;
            claimed = f;
            out = bulkOut(f);
            openName = d.getDeviceName();
            call.resolve();
        });
    }

    /** Writes all of `data` (base64), giving up after `timeoutMs`. A rejection carries `written`, the bytes that got out. */
    @PluginMethod
    public void write(PluginCall call) {
        String data = call.getString("data");
        int timeoutMs = call.getInt("timeoutMs", 10000);
        io.execute(() -> {
            if (connection == null || data == null) {
                call.reject("The USB printer is not open", "WRITE_FAILED");
                return;
            }
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            long deadline = SystemClock.elapsedRealtime() + timeoutMs;
            int sent = 0;
            while (sent < bytes.length) {
                long left = deadline - SystemClock.elapsedRealtime();
                int n = left <= 0 ? -1
                        : connection.bulkTransfer(out, bytes, sent, Math.min(MAX_TRANSFER, bytes.length - sent), (int) left);
                if (n > 0) {
                    sent += n;
                    continue;
                }
                JSObject info = new JSObject();
                info.put("written", sent);
                if (!manager().getDeviceList().containsKey(openName)) {
                    call.reject("The USB printer was unplugged", "UNPLUGGED", info);
                } else if (SystemClock.elapsedRealtime() >= deadline) {
                    call.reject("The USB printer did not take the data in time", "TIMEOUT", info);
                } else {
                    call.reject("The USB transfer failed", "WRITE_FAILED", info);
                }
                return;
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void close(PluginCall call) {
        io.execute(() -> {
            release();
            call.resolve();
        });
    }

    private void release() {
        if (connection == null) return;
        try {
            connection.releaseInterface(claimed);
            connection.close();
        } catch (RuntimeException ignored) {
            // An unplugged device is already gone.
        }
        connection = null;
        claimed = null;
        out = null;
        openName = null;
    }

    @Override
    protected void handleOnDestroy() {
        io.execute(this::release);
        io.shutdown();
    }
}
