{ pkgs, ... }:
{
  services.caddy = {
    enable = true;
    configFile = ./Caddyfile;
    package = pkgs.caddy.withPlugins {
      plugins = [ "github.com/mholt/caddy-l4@v0.1.1" ];
      hash = "sha256-L0jFfNEkgE9xdmmzbJR5XW/b0OVfD7lP2SFc9EPRK+4=";
    };
  };

  networking.firewall.allowedTCPPorts = [
    80
    443
  ];
}
