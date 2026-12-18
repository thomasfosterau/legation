package legation

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class TransportErrorTest {

    @Test
    fun syncRejectedReasonFromWire() {
        assertEquals(SyncRejectedReason.Unauthorized, SyncRejectedReason.fromWire("Unauthorized"))
        assertEquals(SyncRejectedReason.Forbidden, SyncRejectedReason.fromWire("Forbidden"))
        assertEquals(SyncRejectedReason.Invalid, SyncRejectedReason.fromWire("Invalid"))
        assertEquals(SyncRejectedReason.Unavailable, SyncRejectedReason.fromWire("Unavailable"))
        assertEquals(SyncRejectedReason.Internal, SyncRejectedReason.fromWire("Internal"))
        assertEquals(SyncRejectedReason.Internal, SyncRejectedReason.fromWire("unknown"))
        assertEquals(SyncRejectedReason.Internal, SyncRejectedReason.fromWire(null))
    }

    @Test
    fun onlyUnavailableIsRetryable() {
        assertTrue(SyncRejectedException(SyncRejectedReason.Unavailable, "x").isRetryable)
        assertFalse(SyncRejectedException(SyncRejectedReason.Unauthorized, "x").isRetryable)
        assertFalse(SyncRejectedException(SyncRejectedReason.Forbidden, "x").isRetryable)
        assertFalse(SyncRejectedException(SyncRejectedReason.Invalid, "x").isRetryable)
        assertFalse(SyncRejectedException(SyncRejectedReason.Internal, "x").isRetryable)
        assertFalse(VersionNotSupportedException("x").isRetryable)
        assertTrue(TransportException("x").isRetryable)
    }

    @Test
    fun syncRejectedExceptionCarriesItsReason() {
        val e = SyncRejectedException(SyncRejectedReason.Forbidden, "denied")
        assertEquals(SyncRejectedReason.Forbidden, e.reason)
        assertEquals("denied", e.message)
    }

    @Test
    fun versionNotSupportedCarriesSchemaVersion() {
        val e = VersionNotSupportedException("update", "v1")
        assertEquals("v1", e.schemaVersion)
        assertEquals("update", e.message)
    }
}
