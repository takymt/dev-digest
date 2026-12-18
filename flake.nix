{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    # Node.js 26.15.0 has a critical bug and is what nixos-unstable ships today.
    # Take Node from master (26.15.1) until the fix reaches nixos-unstable.
    nixpkgs-master.url = "github:NixOS/nixpkgs/master";
  };

  outputs =
    { nixpkgs, nixpkgs-master, ... }:
    let
      forAllSystems = nixpkgs.lib.genAttrs [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
    in
    {
      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          nodejs = nixpkgs-master.legacyPackages.${system}.nodejs_26;
        in
        {
          default =
            assert pkgs.lib.assertMsg (nodejs.version != "26.15.0") "Node.js 26.15.0 has a critical bug";
            pkgs.mkShell {
              packages = [
                nodejs
                pkgs.pnpm
                pkgs.sqlite
                pkgs.pinact
              ];
            };
        }
      );
    };
}
