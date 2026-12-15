# Rex server on the host's tailscaled. Pumpkin is tagged on the tailnet, so the
# node has no person owner and tailnetAllowIdentified is required to admit
# Tailscale callers permitted by the tailnet ACLs.
{ inputs, user, ... }:
{
  imports = [ inputs.rex.nixosModules.default ];

  services.rex = {
    enable = true;
    user = user.username;
    group = "users";
    tailnetAllowIdentified = true;
    extraListen = [ "tailnet://:7297" ];
  };

  networking.firewall.interfaces.tailscale0.allowedTCPPorts = [ 7297 ];
}
