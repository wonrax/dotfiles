# tg-proxy for Pumpkin's Hermes gateway: only the gateway's Telegram Bot API
# traffic goes out through yorgos. Other hosts keep their own egress.
#
# Why: from Pumpkin's uplink, TLS to api.telegram.org takes ~1.5-2s and
# pinned-IP connections reset periodically, so the gateway re-walks IPs and
# re-sticks (2-5s per flip). Via yorgos: ~0.35s TLS, both IPs stable.
{
  ...
}:
{
  services.tinyproxy = {
    enable = true;
    settings = {
      Port = 18888;
      Listen = "0.0.0.0";
      # tailscale-only caller; the firewall below is the real gate.
      Allow = [
        "127.0.0.1"
        "100.92.183.69"
      ];
      # CONNECT is only for https://api.telegram.org
      ConnectPort = 443;
      Timeout = 30;
      DisableViaHeader = "Yes";
    };
  };

  networking.firewall.interfaces.tailscale0.allowedTCPPorts = [ 18888 ];
}
