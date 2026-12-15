import { lazyWithChunkRecovery } from './utils/lazyWithChunkRecovery';

export const WorkspaceBrowser = lazyWithChunkRecovery(
  () => import('./components/WorkspaceBrowser'),
  'WorkspaceBrowser',
  (module) => module.default
);
export const PreviewPanel = lazyWithChunkRecovery(
  () => import('./components/PreviewPanel'),
  'PreviewPanel',
  (module) => module.PreviewPanel
);
export const SettingsModal = lazyWithChunkRecovery(
  () => import('./components/SettingsModal'),
  'SettingsModal',
  (module) => module.SettingsModal
);
export const BookmarkModal = lazyWithChunkRecovery(
  () => import('./components/BookmarkModal'),
  'BookmarkModal',
  (module) => module.BookmarkModal
);
export const ApiSettingsModal = lazyWithChunkRecovery(
  () => import('./components/ApiSettingsModal'),
  'ApiSettingsModal'
);
export const BrowserSettingsModal = lazyWithChunkRecovery(
  () => import('./components/BrowserSettingsModal'),
  'BrowserSettingsModal',
  (module) => module.BrowserSettingsModal
);
export const ProcessManagerModal = lazyWithChunkRecovery(
  () => import('./components/ProcessManagerModal'),
  'ProcessManagerModal',
  (module) => module.ProcessManagerModal
);
export const DeviceRelayPanel = lazyWithChunkRecovery(
  () => import('./components/DeviceRelayPanel'),
  'DeviceRelayPanel',
  (module) => module.DeviceRelayPanel
);
export const RemoteDesktopPanel = lazyWithChunkRecovery(
  () => import('./components/RemoteDesktopPanel'),
  'RemoteDesktopPanel'
);
export const RemoteHostPanel = lazyWithChunkRecovery(
  () => import('./components/RemoteHostPanel'),
  'RemoteHostPanel'
);
export const RemoteTunnelsPanel = lazyWithChunkRecovery(
  () => import('./components/RemoteTunnelsPanel'),
  'RemoteTunnelsPanel'
);
export const FolderBrowserModal = lazyWithChunkRecovery(
  () => import('./components/FolderBrowserModal'),
  'FolderBrowserModal',
  (module) => module.FolderBrowserModal
);
export const AddScanFolderModal = lazyWithChunkRecovery(
  () => import('./components/AddScanFolderModal'),
  'AddScanFolderModal',
  (module) => module.AddScanFolderModal
);
export const FileManager = lazyWithChunkRecovery(
  () => import('./components/FileManager'),
  'FileManager',
  (module) => module.FileManager
);
export const ScreenshotGallery = lazyWithChunkRecovery(
  () => import('./components/ScreenshotGallery'),
  'ScreenshotGallery',
  (module) => module.ScreenshotGallery
);
export const ReportProblemSheet = lazyWithChunkRecovery(
  () => import('./components/ReportProblemSheet'),
  'ReportProblemSheet',
  (module) => module.ReportProblemSheet
);
export const ProblemsPanel = lazyWithChunkRecovery(
  () => import('./components/ProblemsPanel'),
  'ProblemsPanel',
  (module) => module.ProblemsPanel
);
export const CommandPalette = lazyWithChunkRecovery(
  () => import('./components/CommandPalette'),
  'CommandPalette',
  (module) => module.CommandPalette
);
export const FindInThread = lazyWithChunkRecovery(
  () => import('./components/FindInThread'),
  'FindInThread',
  (module) => module.FindInThread
);
export const SystemResourcesView = lazyWithChunkRecovery(
  () => import('./components/SystemResourcesView'),
  'SystemResourcesView',
  (module) => module.SystemResourcesView
);
