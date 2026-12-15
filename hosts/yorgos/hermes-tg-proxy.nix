# Egress HTTPS proxy for Pumpkin's AI agent gateway: routes Pumpkin's gateway
# outbound HTTPS (Telegram Bot API, LLM providers, web tools) through yorgos.
# Other hosts keep their own egress.
#
# Why: from Pumpkin's uplink, TLS to api.telegram.org takes ~1.5-2s and
# pinned-IP connections reset periodically. Via yorgos: ~0.35s TLS, stable.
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
      ConnectPort = 443;
      # High enough for Telegram long-polling and slow-thinking LLM streams.
      Timeout = 180;
      DisableViaHeader = "Yes";
    };
  };

  networking.firewall.interfaces.tailscale0.allowedTCPPorts = [ 18888 ];
}
