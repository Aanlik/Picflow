import { api } from '../config/api';
import { parseContentDispositionFilename } from '../utils/contentDisposition';

export interface Archive {
  id: number;
  slug: string;
  eventName: string;
  eventDate: string;
  archivedAt: string;
  expiresAt: string;
  photoCount: number;
  originalSize: number;
  archiveSize: number;
  archivePath?: string;
}

export interface ArchiveDetails extends Archive {
  colorTheme?: string;
  createdAt: string;
  photos: Array<{
    filename: string;
    type: string;
    size_bytes: number;
    uploaded_at: string;
  }>;
  archiveFile?: {
    size: number;
    createdAt: string;
    path: string;
  };
}

export type ArchiveSortBy = 'date' | 'name' | 'size';

export interface ArchivesResponse {
  archives: Archive[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  // Aggregates over the whole filtered set, not the page — the stat cards
  // summed the loaded rows, so they described 20 archives out of 802.
  totals?: {
    archives: number;
    photos: number;
    archiveSize: number;
  };
}

export const archiveService = {
  // Get all archives — pagination, search and sort are all
  // resolved server-side so they apply to the whole archive table.
  async getArchives(
    page: number = 1,
    limit: number = 20,
    search?: string,
    sortBy?: ArchiveSortBy
  ): Promise<ArchivesResponse> {
    const response = await api.get<ArchivesResponse>('/admin/archives', {
      params: { page, limit, search: search || undefined, sortBy }
    });
    return response.data;
  },

  // Get single archive details
  async getArchiveDetails(id: number): Promise<ArchiveDetails> {
    const response = await api.get<ArchiveDetails>(`/admin/archives/${id}`);
    return response.data;
  },

  // Restore archive
  async restoreArchive(id: number): Promise<void> {
    await api.post(`/admin/archives/${id}/restore`);
  },

  // Download archive
  async downloadArchive(id: number, filename: string): Promise<void> {
    const response = await api.get(`/admin/archives/${id}/download`, {
      responseType: 'blob'
    });

    // Create download link
    const url = window.URL.createObjectURL(new Blob([response.data]));
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', parseContentDispositionFilename(response.headers?.['content-disposition']) || filename);
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => window.URL.revokeObjectURL(url), 30_000);
  },

  // Delete archive permanently
  async deleteArchive(id: number): Promise<{ deliveryCleanupPending: boolean }> {
    const response = await api.delete(`/admin/archives/${id}`);
    return { deliveryCleanupPending: Boolean(response.data?.deliveryCleanupPending) };
  },

  // Format bytes to human readable
  formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }
};
