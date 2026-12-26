package com.tenzpos.counter;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Rect;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

/**
 * Reads the text on a photo of a bill with ML Kit's recogniser for Latin letters, which is part of the app: it works with no
 * connection. It gives back each line with where it sits, and the app puts the rows together.
 */
@CapacitorPlugin(name = "TextReader")
public class TextReaderPlugin extends Plugin {

    @PluginMethod
    public void read(PluginCall call) {
        String data = call.getString("data");
        Bitmap picture = null;
        if (data != null) {
            try {
                byte[] bytes = Base64.decode(data, Base64.DEFAULT);
                picture = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
            } catch (IllegalArgumentException | OutOfMemoryError e) {
                picture = null;
            }
        }
        if (picture == null) {
            call.reject("Not a picture", "FAILED");
            return;
        }
        TextRecognizer reader = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
        reader.process(InputImage.fromBitmap(picture, 0))
                .addOnSuccessListener(found -> {
                    JSArray lines = new JSArray();
                    for (Text.TextBlock block : found.getTextBlocks()) {
                        for (Text.Line line : block.getLines()) {
                            Rect box = line.getBoundingBox();
                            if (box == null) continue;
                            JSObject out = new JSObject();
                            out.put("text", line.getText());
                            out.put("x", box.left);
                            out.put("y", box.top);
                            out.put("height", box.height());
                            out.put("confidence", (double) line.getConfidence());
                            lines.put(out);
                        }
                    }
                    JSObject result = new JSObject();
                    result.put("lines", lines);
                    call.resolve(result);
                })
                .addOnFailureListener(e -> call.reject("The text could not be read", "FAILED", e))
                .addOnCompleteListener(done -> reader.close());
    }
}
