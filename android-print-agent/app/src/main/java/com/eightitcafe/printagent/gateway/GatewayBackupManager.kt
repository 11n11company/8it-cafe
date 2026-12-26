package com.eightitcafe.printagent.gateway

import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

data class GatewayBackupResult(
    val backupFile: File,
    val manifestFile: File,
    val sha256: String,
    val invoiceCount: Long,
    val lastOutboxSeq: Long,
    val authorityGeneration: Long
)

/**
 * WAL-aware encrypted SQLite backup and restore manager.
 * Protects against restoring stale backups over newer genuine financial transactions.
 */
class GatewayBackupManager(
    private val driver: GatewaySqlDriver,
    private val aesKey256: ByteArray
) {
    fun createEncryptedBackup(outputDir: File, timestampTag: String = System.currentTimeMillis().toString()): GatewayBackupResult {
        outputDir.mkdirs()
        driver.checkpointWal()

        val invCount = ((driver.query("SELECT COUNT(*) AS c FROM invoices").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
        val outboxSeq = ((driver.query("SELECT COALESCE(MAX(operation_seq), 0) AS m FROM sync_outbox").firstOrNull()?.get("m") as? Number)?.toLong()) ?: 0L
        val authGen = ((driver.query("SELECT authority_generation AS g FROM gateway_state WHERE id = 1").firstOrNull()?.get("g") as? Number)?.toLong()) ?: 1L

        val dbBytes = File(driver.databasePath()).readBytes()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(aesKey256, "AES"))
        val iv = cipher.iv
        val enc = cipher.doFinal(dbBytes)

        val payload = ByteArray(1 + iv.size + enc.size)
        payload[0] = iv.size.toByte()
        System.arraycopy(iv, 0, payload, 1, iv.size)
        System.arraycopy(enc, 0, payload, 1 + iv.size, enc.size)

        val backupFile = File(outputDir, "gateway-backup-$timestampTag.enc")
        backupFile.writeBytes(payload)
        val sha256 = sha256Hex(payload)

        val manifest = JSONObject().apply {
            put("version", 1)
            put("fileName", backupFile.name)
            put("sha256", sha256)
            put("invoiceCount", invCount)
            put("lastOutboxSeq", outboxSeq)
            put("authorityGeneration", authGen)
            put("createdAtEpochMs", System.currentTimeMillis())
        }
        val manifestFile = File(outputDir, "gateway-backup-$timestampTag.manifest.json")
        manifestFile.writeText(manifest.toString(2))

        return GatewayBackupResult(backupFile, manifestFile, sha256, invCount, outboxSeq, authGen)
    }

    fun restoreEncryptedBackup(
        backupFile: File,
        manifestFile: File,
        targetDbFile: File,
        allowOverwriteNewerData: Boolean = false
    ) {
        val manifest = JSONObject(manifestFile.readText())
        val expectedSha = manifest.getString("sha256").lowercase()
        val payload = backupFile.readBytes()
        val actualSha = sha256Hex(payload)
        if (actualSha != expectedSha) {
            throw GatewaySecurityException("BACKUP_CHECKSUM_MISMATCH", 400, "Backup integrity check failed.")
        }

        if (!allowOverwriteNewerData && targetDbFile.exists()) {
            val currentInv = ((driver.query("SELECT COUNT(*) AS c FROM invoices").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
            val currentSeq = ((driver.query("SELECT COALESCE(MAX(operation_seq), 0) AS m FROM sync_outbox").firstOrNull()?.get("m") as? Number)?.toLong()) ?: 0L
            val backupInv = manifest.getLong("invoiceCount")
            val backupSeq = manifest.getLong("lastOutboxSeq")
            if (currentInv > backupInv || currentSeq > backupSeq) {
                throw GatewaySecurityException(
                    "STALE_BACKUP_REJECTED",
                    409,
                    "Refusing to restore stale backup ($backupInv invoices / seq $backupSeq) over newer local transactions ($currentInv invoices / seq $currentSeq)."
                )
            }
        }

        val ivLen = payload[0].toInt()
        val iv = payload.copyOfRange(1, 1 + ivLen)
        val enc = payload.copyOfRange(1 + ivLen, payload.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(aesKey256, "AES"), GCMParameterSpec(128, iv))
        val plainDb = cipher.doFinal(enc)

        driver.close()
        File("${targetDbFile.absolutePath}-wal").delete()
        File("${targetDbFile.absolutePath}-shm").delete()
        targetDbFile.writeBytes(plainDb)
    }

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    companion object {
        const val MIN_RECOVERY_PASSPHRASE_LENGTH = 12
        const val PBKDF2_ITERATIONS = 210_000

        fun deriveRecoveryKey(passphrase: String, salt: ByteArray): ByteArray {
            if (passphrase.length < MIN_RECOVERY_PASSPHRASE_LENGTH) {
                throw GatewaySecurityException(
                    "WEAK_RECOVERY_PASSPHRASE",
                    400,
                    "Recovery passphrase must be at least $MIN_RECOVERY_PASSPHRASE_LENGTH characters."
                )
            }
            val factory = javax.crypto.SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
            val spec = javax.crypto.spec.PBEKeySpec(passphrase.toCharArray(), salt, PBKDF2_ITERATIONS, 256)
            return factory.generateSecret(spec).encoded
        }
    }
}
