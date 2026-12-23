/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_CHAIN?: string;
  readonly VITE_RPC_URL?: string;
  readonly VITE_HASHPERP_ADDRESS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
