{ pkgs }:
{
  default = pkgs.mkShell {
    packages = with pkgs; [
      deno
      nixfmt
    ];
  };
}
