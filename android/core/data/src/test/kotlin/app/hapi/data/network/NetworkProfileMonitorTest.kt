package app.hapi.data.network

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class NetworkProfileMonitorTest {

    @Test
    fun `stays fast until min samples exceed threshold`() {
        val monitor = NetworkProfileMonitor()
        assertEquals(NetworkProfile.FAST, monitor.currentProfile())
        assertNull(monitor.slidingP75RttMs())

        monitor.recordRttSample(800L)
        monitor.recordRttSample(800L)
        assertEquals(NetworkProfile.FAST, monitor.currentProfile())

        monitor.recordRttSample(800L)
        assertEquals(800L, monitor.slidingP75RttMs())
        assertEquals(NetworkProfile.SLOW, monitor.currentProfile())
    }

    @Test
    fun `save data overrides fast and slow transport`() {
        val monitor = NetworkProfileMonitor()
        monitor.setSaveData(true)
        assertEquals(NetworkProfile.SAVE_DATA, monitor.currentProfile())
        monitor.setSaveData(false)
        monitor.setSlowTransport(true)
        assertEquals(NetworkProfile.SLOW, monitor.currentProfile())
    }
}
