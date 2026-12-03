# Article extractor for Gota on the Kobo. Reachable only over the tailnet;
# the Kobo runs tailscaled in userspace mode and reaches it through
# tailscaled's local HTTP proxy, so plain HTTP here is fine: WireGuard
# encrypts the hop and the only cleartext leg is loopback on the Kobo.
{ config, ... }:
{
  imports = [ ../../pkgs/article-extractor/module.nix ];

  # Envfile with FIRECRAWL_API_KEY=fc-...  Without it the service still works,
  # it just always fetches pages directly.
  services.onepassword-secrets.secrets.articleExtractor = {
    reference = "op://host-pumpkin/article-extractor/envfile";
  };

  services.article-extractor = {
    enable = true;
    listenAddress = ":8787";
    openFirewallOn = [ "tailscale0" ];
    environmentFile = config.services.onepassword-secrets.secretPaths.articleExtractor;
    settings = {
      MAX_BYTES = toString (10 * 1024 * 1024);
      TIMEOUT_S = "20";
      FIRECRAWL_TIMEOUT_S = "30";
    };
  };

  systemd.services.article-extractor = {
    after = [ "opnix-secrets.service" ];
    wants = [ "opnix-secrets.service" ];
  };
}
