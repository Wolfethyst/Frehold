/**
 * Minimal client for the ProfileRegistry contract. Reads go straight to the
 * chain (public client); writes are relayed — the service pays gas so users
 * never see MATIC. The chain remains the source of truth; this service is a
 * cache and can be rebuilt from events alone.
 */
import { createPublicClient, http, encodeFunctionData, keccak256, toHex } from "viem";
import { polygonAmoy } from "viem/chains";

export const REGISTRY_ABI = [
  {
    name: "createProfile",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "profileId", type: "bytes32" },
      { name: "firstWallet", type: "address" },
    ],
    outputs: [],
  },
  {
    name: "linkWallet",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "profileId", type: "bytes32" }],
    outputs: [],
  },
  {
    name: "unlinkWallet",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "profileId", type: "bytes32" }],
    outputs: [],
  },
  {
    name: "isWalletAuthorized",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "profileId", type: "bytes32" },
      { name: "wallet", type: "address" },
    ],
    outputs: [{ type: "bool" }],
  },
  {
    name: "profileOf",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "wallet", type: "address" }],
    outputs: [{ type: "bytes32" }],
  },
] as const;

export interface RegistryConfig {
  rpcUrl: string;
  registryAddress: `0x${string}`;
}

export class RegistryClient {
  private publicClient;
  private config;

  constructor(config: RegistryConfig) {
    this.config = config;
    this.publicClient = createPublicClient({
      chain: polygonAmoy,
      transport: http(config.rpcUrl),
    });
  }

  /** Deterministic profileId from an opaque account key. */
  static deriveProfileId(accountKey: string): `0x${string}` {
    return keccak256(toHex(`frehold:profile:v1:${accountKey}`));
  }

  async isWalletAuthorized(profileId: `0x${string}`, wallet: `0x${string}`): Promise<boolean> {
    return this.publicClient.readContract({
      address: this.config.registryAddress,
      abi: REGISTRY_ABI,
      functionName: "isWalletAuthorized",
      args: [profileId, wallet],
    });
  }

  async profileOf(wallet: `0x${string}`): Promise<`0x${string}`> {
    return this.publicClient.readContract({
      address: this.config.registryAddress,
      abi: REGISTRY_ABI,
      functionName: "profileOf",
      args: [wallet],
    });
  }

  /** ABI-encoded calldata for a relayer to submit. */
  encodeCreateProfile(profileId: `0x${string}`, firstWallet: `0x${string}`): `0x${string}` {
    return encodeFunctionData({
      abi: REGISTRY_ABI,
      functionName: "createProfile",
      args: [profileId, firstWallet],
    });
  }

  encodeLinkWallet(profileId: `0x${string}`): `0x${string}` {
    return encodeFunctionData({
      abi: REGISTRY_ABI,
      functionName: "linkWallet",
      args: [profileId],
    });
  }
}
