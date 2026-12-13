package app.hapi.data.net

import java.net.InetAddress
import kotlin.test.Test
import kotlin.test.assertEquals
import okhttp3.Dns

class Ipv4PreferredDnsTest {

    private fun ip(literal: String): InetAddress = InetAddress.getByName(literal)

    private fun stubDns(addresses: List<InetAddress>): Dns = object : Dns {
        override fun lookup(hostname: String): List<InetAddress> = addresses
    }

    @Test
    fun `reorders IPv4 addresses ahead of IPv6 while preserving relative order within each family`() {
        val v6a = ip("2606:4700:3034::6815:1270")
        val v6b = ip("2606:4700:3035::ac43:b59e")
        val v4a = ip("172.67.181.158")
        val v4b = ip("104.21.18.112")
        val dns = Ipv4PreferredDns(stubDns(listOf(v6a, v4a, v6b, v4b)))

        val resolved = dns.lookup("backup2.example.com")

        assertEquals(listOf(v4a, v4b, v6a, v6b), resolved)
    }

    @Test
    fun `keeps IPv6-only and IPv4-only lists untouched`() {
        val v6a = ip("2606:4700::1")
        val v6b = ip("2606:4700::2")
        val v4a = ip("198.51.100.10")
        val v4b = ip("104.21.18.112")

        assertEquals(listOf(v6a, v6b), Ipv4PreferredDns(stubDns(listOf(v6a, v6b))).lookup("v6.only"))
        assertEquals(listOf(v4a, v4b), Ipv4PreferredDns(stubDns(listOf(v4a, v4b))).lookup("v4.only"))
        assertEquals(listOf(v4a), Ipv4PreferredDns(stubDns(listOf(v4a))).lookup("single"))
        assertEquals(emptyList(), Ipv4PreferredDns(stubDns(emptyList())).lookup("empty"))
    }
}
