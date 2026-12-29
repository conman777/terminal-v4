package dev.terminalv4.mobile;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;

import androidx.browser.customtabs.CustomTabsIntent;

public final class MainActivity extends Activity {
    private static final String ORIGIN = "origin";

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        setContentView(R.layout.workspace);
        SharedPreferences prefs = getPreferences(MODE_PRIVATE);
        EditText address = findViewById(R.id.address);
        CheckBox remember = findViewById(R.id.remember);
        Button connect = findViewById(R.id.connect);
        String saved = ServerAddress.origin(prefs.getString(ORIGIN, null));
        if (saved != null) {
            address.setText(saved);
            remember.setChecked(true);
        }
        remember.setOnCheckedChangeListener((button, checked) -> {
            if (!checked) prefs.edit().remove(ORIGIN).apply();
        });
        address.setOnEditorActionListener((field, action, event) -> {
            if (action != EditorInfo.IME_ACTION_GO) return false;
            return connect.performClick();
        });
        connect.setOnClickListener(button -> {
            String origin = ServerAddress.origin(address.getText().toString());
            if (origin == null) {
                address.setError(getString(R.string.invalid_server));
                address.requestFocus();
                return;
            }
            address.setText(origin);
            try {
                new CustomTabsIntent.Builder().setShowTitle(true).build()
                        .launchUrl(this, Uri.parse(origin + "/"));
                if (remember.isChecked()) prefs.edit().putString(ORIGIN, origin).apply();
            } catch (ActivityNotFoundException | SecurityException unavailable) {
                address.setError(getString(R.string.no_browser));
                address.requestFocus();
            }
        });
    }
}
