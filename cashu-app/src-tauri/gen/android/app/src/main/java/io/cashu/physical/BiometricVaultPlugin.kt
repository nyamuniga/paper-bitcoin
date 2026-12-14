package io.cashu.physical

import android.app.Activity
import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Base64
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import java.util.Arrays
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@InvokeArg
class EnrollBiometricArgs {
    lateinit var secret: String
    var title: String = "Enable Biometric Unlock"
    var subtitle: String = "Verify your fingerprint to protect your wallet"
    var cancelTitle: String = "Cancel"
}

@InvokeArg
class UnlockBiometricArgs {
    var title: String = "Unlock BitNotes"
    var subtitle: String = "Verify your fingerprint to unlock your wallet"
    var cancelTitle: String = "Use Passphrase"
}

@TauriPlugin
class BiometricVaultPlugin(private val activity: Activity) : Plugin(activity) {
    companion object {
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val KEY_ALIAS = "io.cashu.physical.wallet_passphrase_v1"
        private const val PREFS_NAME = "bitnotes_biometric_vault"
        private const val PREF_CIPHERTEXT = "passphrase_ct_v1"
        private const val PREF_IV = "passphrase_iv_v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_BITS = 128
    }

    private fun prefs() = activity.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private fun getOrCreateKey(forceRecreate: Boolean = false): SecretKey {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        if (forceRecreate && ks.containsAlias(KEY_ALIAS)) {
            ks.deleteEntry(KEY_ALIAS)
        }
        if (ks.containsAlias(KEY_ALIAS)) {
            val existing = ks.getKey(KEY_ALIAS, null) as? SecretKey
            if (existing != null) return existing
        }

        fun generate(useStrongBox: Boolean): SecretKey {
            val keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
            val builder = KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setUserAuthenticationRequired(true)
                .setInvalidatedByBiometricEnrollment(true)

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                builder.setUserAuthenticationParameters(
                    0,
                    KeyProperties.AUTH_BIOMETRIC_STRONG
                )
            } else {
                @Suppress("DEPRECATION")
                builder.setUserAuthenticationValidityDurationSeconds(-1)
            }

            if (useStrongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                builder.setIsStrongBoxBacked(true)
            }

            keyGenerator.init(builder.build())
            return keyGenerator.generateKey()
        }

        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                generate(useStrongBox = true)
            } catch (_: StrongBoxUnavailableException) {
                generate(useStrongBox = false)
            }
        } else {
            generate(useStrongBox = false)
        }
    }

    private fun clearStoredVault() {
        try {
            val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            if (ks.containsAlias(KEY_ALIAS)) {
                ks.deleteEntry(KEY_ALIAS)
            }
        } catch (_: Exception) {
            // Best-effort keystore cleanup
        }
        prefs().edit().remove(PREF_CIPHERTEXT).remove(PREF_IV).apply()
    }

    @Command
    fun checkStatus(invoke: Invoke) {
        val manager = BiometricManager.from(activity)
        val canAuth = manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
        val hasStored = !prefs().getString(PREF_CIPHERTEXT, null).isNullOrEmpty() &&
            !prefs().getString(PREF_IV, null).isNullOrEmpty()

        val result = JSObject()
        when (canAuth) {
            BiometricManager.BIOMETRIC_SUCCESS -> {
                result.put("supported", true)
                result.put("enrolled", true)
                result.put("biometryType", "fingerprint")
                result.put("reason", null)
            }
            BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED -> {
                result.put("supported", true)
                result.put("enrolled", false)
                result.put("biometryType", "fingerprint")
                result.put("reason", "Enroll a fingerprint or strong biometric in Android Settings to enable biometric unlock.")
            }
            BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE,
            BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE,
            BiometricManager.BIOMETRIC_ERROR_UNSUPPORTED -> {
                result.put("supported", false)
                result.put("enrolled", false)
                result.put("biometryType", "none")
                result.put("reason", "Strong biometric hardware is unavailable on this device.")
            }
            else -> {
                result.put("supported", false)
                result.put("enrolled", false)
                result.put("biometryType", "none")
                result.put("reason", "Biometric authentication is currently unavailable.")
            }
        }
        result.put("hasStored", hasStored)
        invoke.resolve(result)
    }

    @Command
    fun enrollSecret(invoke: Invoke) {
        val args = invoke.parseArgs(EnrollBiometricArgs::class.java)
        val fragmentActivity = activity as? FragmentActivity
        if (fragmentActivity == null) {
            invoke.reject("BIOMETRIC_ERROR: Activity does not support BiometricPrompt.")
            return
        }

        val cipher: Cipher = try {
            val key = getOrCreateKey(forceRecreate = true)
            Cipher.getInstance(TRANSFORMATION).apply {
                init(Cipher.ENCRYPT_MODE, key)
            }
        } catch (e: Exception) {
            invoke.reject("BIOMETRIC_ERROR: Failed to initialize Android Keystore cipher: ${e.message}")
            return
        }

        fragmentActivity.runOnUiThread {
            val executor = ContextCompat.getMainExecutor(fragmentActivity)
            val promptInfo = BiometricPrompt.PromptInfo.Builder()
                .setTitle(args.title)
                .setSubtitle(args.subtitle)
                .setNegativeButtonText(args.cancelTitle)
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                .build()

            val prompt = BiometricPrompt(
                fragmentActivity,
                executor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        val authedCipher = result.cryptoObject?.cipher
                        if (authedCipher == null) {
                            invoke.reject("BIOMETRIC_ERROR: Missing authenticated cipher.")
                            return
                        }
                        val secretBytes = args.secret.toByteArray(StandardCharsets.UTF_8)
                        try {
                            val encrypted = authedCipher.doFinal(secretBytes)
                            val iv = authedCipher.iv
                            prefs().edit()
                                .putString(PREF_CIPHERTEXT, Base64.encodeToString(encrypted, Base64.NO_WRAP))
                                .putString(PREF_IV, Base64.encodeToString(iv, Base64.NO_WRAP))
                                .apply()
                            val res = JSObject()
                            res.put("stored", true)
                            res.put("securityTier", "hardware_gated")
                            invoke.resolve(res)
                        } catch (e: Exception) {
                            clearStoredVault()
                            invoke.reject("BIOMETRIC_ERROR: Failed to encrypt credential: ${e.message}")
                        } finally {
                            Arrays.fill(secretBytes, 0.toByte())
                        }
                    }

                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                        clearStoredVault()
                        when (errorCode) {
                            BiometricPrompt.ERROR_NEGATIVE_BUTTON,
                            BiometricPrompt.ERROR_USER_CANCELED,
                            BiometricPrompt.ERROR_CANCELED ->
                                invoke.reject("BIOMETRIC_CANCELLED: $errString")
                            BiometricPrompt.ERROR_LOCKOUT,
                            BiometricPrompt.ERROR_LOCKOUT_PERMANENT ->
                                invoke.reject("BIOMETRIC_LOCKOUT: $errString")
                            else ->
                                invoke.reject("BIOMETRIC_ERROR: $errString")
                        }
                    }
                }
            )

            prompt.authenticate(promptInfo, BiometricPrompt.CryptoObject(cipher))
        }
    }

    @Command
    fun unlockSecret(invoke: Invoke) {
        val args = invoke.parseArgs(UnlockBiometricArgs::class.java)
        val fragmentActivity = activity as? FragmentActivity
        if (fragmentActivity == null) {
            invoke.reject("BIOMETRIC_ERROR: Activity does not support BiometricPrompt.")
            return
        }

        val ctB64 = prefs().getString(PREF_CIPHERTEXT, null)
        val ivB64 = prefs().getString(PREF_IV, null)
        if (ctB64.isNullOrEmpty() || ivB64.isNullOrEmpty()) {
            invoke.reject("BIOMETRIC_INVALIDATED: Biometric credential not found. Please unlock with your passphrase.")
            return
        }

        val ciphertext = Base64.decode(ctB64, Base64.NO_WRAP)
        val iv = Base64.decode(ivB64, Base64.NO_WRAP)

        val cipher: Cipher = try {
            val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            val key = ks.getKey(KEY_ALIAS, null) as? SecretKey
                ?: throw KeyPermanentlyInvalidatedException("Key alias missing")
            Cipher.getInstance(TRANSFORMATION).apply {
                init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
            }
        } catch (_: KeyPermanentlyInvalidatedException) {
            clearStoredVault()
            invoke.reject("BIOMETRIC_INVALIDATED: Biometrics changed on this device. Please unlock with your passphrase and re-enable biometric unlock.")
            return
        } catch (e: Exception) {
            clearStoredVault()
            invoke.reject("BIOMETRIC_INVALIDATED: Biometric key unavailable (${e.message}). Please unlock with your passphrase.")
            return
        }

        fragmentActivity.runOnUiThread {
            val executor = ContextCompat.getMainExecutor(fragmentActivity)
            val promptInfo = BiometricPrompt.PromptInfo.Builder()
                .setTitle(args.title)
                .setSubtitle(args.subtitle)
                .setNegativeButtonText(args.cancelTitle)
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                .build()

            val prompt = BiometricPrompt(
                fragmentActivity,
                executor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        val authedCipher = result.cryptoObject?.cipher
                        if (authedCipher == null) {
                            invoke.reject("BIOMETRIC_ERROR: Missing authenticated cipher.")
                            return
                        }
                        var decrypted: ByteArray? = null
                        try {
                            decrypted = authedCipher.doFinal(ciphertext)
                            val secret = String(decrypted, StandardCharsets.UTF_8)
                            val res = JSObject()
                            res.put("secret", secret)
                            res.put("securityTier", "hardware_gated")
                            invoke.resolve(res)
                        } catch (e: Exception) {
                            clearStoredVault()
                            invoke.reject("BIOMETRIC_INVALIDATED: Failed to decrypt biometric credential: ${e.message}")
                        } finally {
                            decrypted?.let { Arrays.fill(it, 0.toByte()) }
                        }
                    }

                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                        when (errorCode) {
                            BiometricPrompt.ERROR_NEGATIVE_BUTTON,
                            BiometricPrompt.ERROR_USER_CANCELED,
                            BiometricPrompt.ERROR_CANCELED ->
                                invoke.reject("BIOMETRIC_CANCELLED: $errString")
                            BiometricPrompt.ERROR_LOCKOUT,
                            BiometricPrompt.ERROR_LOCKOUT_PERMANENT ->
                                invoke.reject("BIOMETRIC_LOCKOUT: $errString")
                            else ->
                                invoke.reject("BIOMETRIC_ERROR: $errString")
                        }
                    }
                }
            )

            prompt.authenticate(promptInfo, BiometricPrompt.CryptoObject(cipher))
        }
    }

    @Command
    fun clearSecret(invoke: Invoke) {
        clearStoredVault()
        val res = JSObject()
        res.put("cleared", true)
        invoke.resolve(res)
    }
}
