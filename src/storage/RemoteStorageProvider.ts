import {
  CloudMetadata,
  CloudProvider,
  Metadata,
  RendererVideo,
} from 'main/types';
import StorageClient from './StorageClient';

export type UploadedVideoMatcher = (
  filePath: string,
  metadata: Metadata,
) => boolean;

/**
 * Extended storage client interface for remote backends (WCR Cloud, SMB, S3).
 * Backends are mutually exclusive and selected via `cloudProvider` config.
 */
interface RemoteStorageProvider extends StorageClient {
  readonly provider: CloudProvider;

  /**
   * Initialize or re-read configuration and refresh remote state/status.
   */
  configure(): Promise<void>;

  /**
   * Clean up timers, watchers, or open sockets when switching providers.
   */
  dispose(): void;

  /**
   * Upload a local MP4 file to the remote store.
   */
  putFile(
    file: string,
    rate?: number,
    progressCallback?: (progress: number) => void,
    metadata?: Metadata,
  ): Promise<void>;

  /**
   * Commit metadata for an uploaded video to the remote store.
   */
  postVideo(metadata: CloudMetadata): Promise<void>;

  /**
   * Download a remote video to a target local directory (used by explicit Save/Download).
   */
  getAsFile(
    key: string,
    url: string,
    dir: string,
    progressCallback?: (progress: number) => void,
  ): Promise<void>;

  /**
   * Resolve the playable source for a remote video, preferring any local cache hit
   * and triggering background caching when configured.
   */
  resolvePlaybackSource(video: RendererVideo): Promise<string>;

  /**
   * Notify the provider when local combat recording starts or stops so
   * periodic background polling can pause during active gameplay.
   */
  setRecordingActive?(active: boolean): void;

  /**
   * Whether this provider supports and is configured for live upload during combat.
   */
  isLiveUploadEnabled?(): boolean;

  /**
   * Start streaming a growing recording file to remote storage during combat.
   */
  startLiveUpload?(
    sourcePath: string,
    metadata?: Partial<Metadata>,
    rate?: number,
    finalBaseName?: string,
  ): Promise<boolean>;

  /**
   * Flush trailing bytes and commit a live upload once recording completes.
   */
  finalizeLiveUpload?(
    sourcePath: string,
    finalBaseName: string,
    rate?: number,
    progressCallback?: (progress: number) => void,
    metadata?: Metadata,
  ): Promise<boolean>;

  /**
   * Cancel an in-flight live upload and clean up any temporary remote file.
   */
  abortLiveUpload?(sourcePath?: string): Promise<void>;

  /**
   * Build a lookup matcher from the current remote state to verify which local
   * recordings are already uploaded, or `null` if unavailable/disconnected.
   */
  getUploadedMatcher?(): Promise<UploadedVideoMatcher | null>;
}

export default RemoteStorageProvider;
