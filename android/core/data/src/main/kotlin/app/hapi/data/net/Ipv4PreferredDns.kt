package app.hapi.data.net

import java.net.Inet4Address
import java.net.InetAddress
import okhttp3.Dns

/**
 * OkHttp [Dns] wrapper that stably orders IPv4 ([Inet4Address]) addresses ahead
 * of IPv6 addresses returned by [delegate].
 *
 * OkHttp 4.12 lacks RFC 8305 Happy Eyeballs (`fastFallback`), so on dual-stack
 * mobile networks Android's RFC 6724 sorting puts AAAA records first and a
 * blackholed IPv6 or Cloudflare dual-stack address stalls connection setup for
 * the full 10 s connect timeout. Sorting IPv4 first avoids that serial stall
 * while preserving full IPv6 fallback when IPv4 is unavailable.
 */
class Ipv4PreferredDns(
    private val delegate: Dns = Dns.SYSTEM,
) : Dns {

    override fun lookup(hostname: String): List<InetAddress> {
        val addresses = delegate.lookup(hostname)
        if (addresses.size <= 1) return addresses
        val ipv4 = ArrayList<InetAddress>(addresses.size)
        val other = ArrayList<InetAddress>(addresses.size)
        for (address in addresses) {
            if (address is Inet4Address) {
                ipv4.add(address)
            } else {
                other.add(address)
            }
        }
        if (ipv4.isEmpty() || other.isEmpty()) return addresses
        ipv4.addAll(other)
        return ipv4
    }

    companion object {
        val INSTANCE: Ipv4PreferredDns = Ipv4PreferredDns()
    }
}
