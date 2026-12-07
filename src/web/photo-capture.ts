import { measureGrid } from '../analysis/pixel-grid';
import { measureRegion } from '../analysis/region-analysis';
import type { PixelRect, Rgb } from '../analysis/types';
import { calibrateWhite } from '../analysis/white-calibration';
import type { PhotoSummary, RecordedPhoto } from '../sessions/session-service';
import type { PhotoKind } from '../sessions/types';
import type { ImageType } from '../storage/object-storage';
import type { ApiClient } from './api-client';
import { busy, h, message } from './dom';
import { icon } from './icons';
import {
  ACCEPTED_FILES,
  checkFile,
  loadImage,
  renderPreview,
  type LoadedImage,
} from './image-tools';
import { RegionSelector } from './region-selector';

export interface SampleFields {
  readonly label: string;
  readonly notes: string;
}

export interface PhotoCaptureOptions {
  readonly kind: PhotoKind;
  readonly analyseLabel: string;
  readonly whiteGains?: Rgb;
  /** Returns the sample details, or an error message when they are invalid. */
  readonly sampleFields?: () => SampleFields | string;
  readonly onRecorded: (photo: PhotoSummary) => void;
}

const WHITE_GRID = 12;
const REGION_GRID = 6;

/** "Take photo" / "Upload photo", preview, optional box selection, analysis and upload for one photo. */
export class PhotoCapture {
  readonly element: HTMLElement;
  private readonly workArea = h('div');
  private readonly status = h('div');
  private file: File | undefined;
  private type: ImageType | undefined;
  private image: LoadedImage | undefined;
  private selector: RegionSelector | undefined;

  constructor(
    private readonly api: ApiClient,
    private readonly options: PhotoCaptureOptions,
  ) {
    const camera = this.fileInput(true);
    const library = this.fileInput(false);
    const takePhoto = h('button', { type: 'button' }, icon('camera'), 'Take photo');
    const uploadPhoto = h(
      'button',
      { type: 'button', class: 'secondary' },
      icon('upload'),
      'Upload photo',
    );
    takePhoto.addEventListener('click', () => {
      camera.click();
    });
    uploadPhoto.addEventListener('click', () => {
      library.click();
    });
    this.element = h(
      'div',
      {},
      h('div', { class: 'button-row' }, takePhoto, uploadPhoto),
      camera,
      library,
      this.workArea,
      this.status,
    );
  }

  private fileInput(useCamera: boolean): HTMLInputElement {
    const input = h('input', {
      type: 'file',
      accept: ACCEPTED_FILES,
      hidden: '',
      ...(useCamera ? { capture: 'environment' } : {}),
    });
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      input.value = '';
      if (file !== undefined) {
        void this.show(file, useCamera);
      }
    });
    return input;
  }

  private source: 'camera' | 'upload' = 'upload';

  private async show(file: File, fromCamera: boolean): Promise<void> {
    this.status.replaceChildren(message('info', 'Checking photo...'));
    this.workArea.replaceChildren();
    const check = await checkFile(file);
    if (!check.ok) {
      this.status.replaceChildren(message('fail', check.problem));
      return;
    }
    try {
      this.image = await loadImage(file);
    } catch (error) {
      this.status.replaceChildren(
        message('fail', error instanceof Error ? error.message : 'Could not open the photo.'),
      );
      return;
    }
    this.file = file;
    this.type = check.type;
    this.source = fromCamera ? 'camera' : 'upload';
    const display = h('canvas', { 'aria-label': 'Photo preview' });
    const analyse = h('button', { type: 'button' }, icon('sparkle'), this.options.analyseLabel);
    analyse.addEventListener('click', () => {
      void busy(analyse, 'Analysing...', () => this.submit());
    });
    if (this.options.kind === 'white') {
      display.width = this.image.width;
      display.height = this.image.height;
      display.getContext('2d')?.drawImage(this.image.canvas, 0, 0);
      this.selector = undefined;
    } else {
      this.selector = new RegionSelector(display, this.image.canvas);
    }
    this.workArea.replaceChildren(
      h('div', { class: 'canvas-wrap' }, display),
      h(
        'p',
        { class: 'hint' },
        this.options.kind === 'white'
          ? 'The whole photo is checked box by box; it should show mostly plain white paper.'
          : 'Drag a box over the liquid in the middle of the tube, avoiding glare, the glass edges and any solid at the bottom.',
      ),
      h('div', { class: 'button-row' }, analyse),
    );
    this.status.replaceChildren();
  }

  private async submit(): Promise<void> {
    const { file, image, type } = this;
    if (file === undefined || image === undefined || type === undefined) {
      return;
    }
    const sample = this.options.sampleFields?.();
    if (typeof sample === 'string') {
      this.status.replaceChildren(message('fail', sample));
      return;
    }
    const full: PixelRect = { x: 0, y: 0, width: image.width, height: image.height };
    const area = this.selector?.value ?? full;
    const size = this.options.kind === 'white' ? WHITE_GRID : REGION_GRID;
    const grid = measureGrid(
      image.pixels.data,
      image.width,
      area,
      size,
      size,
      this.options.kind === 'white' ? 'white' : 'region',
    );
    try {
      this.status.replaceChildren(message('info', 'Preparing preview...'));
      const used =
        this.options.kind === 'white'
          ? calibrateWhite(grid).usedCells
          : this.options.whiteGains !== undefined
            ? measureRegion(grid, this.options.whiteGains).usedCells
            : [];
      const preview = await renderPreview(image, {
        ...(this.selector === undefined ? {} : { region: area }),
        grid: { area, cols: size, rows: size, used },
      });
      this.status.replaceChildren(message('info', 'Saving results...'));
      const recorded = await this.api.post<RecordedPhoto>('api/session/photos', {
        kind: this.options.kind,
        file: {
          name: file.name || `photo.${type.split('/')[1] ?? 'jpg'}`,
          type,
          size: file.size,
          previewSize: preview.size,
          source: this.source,
        },
        image: { width: image.width, height: image.height },
        ...(this.selector === undefined ? {} : { region: area }),
        grid,
        ...(sample === undefined ? {} : { sample }),
      });
      this.status.replaceChildren(message('info', 'Uploading photo...'));
      await Promise.all([
        this.api.upload(recorded.uploads.original.url, recorded.uploads.original.contentType, file),
        this.api.upload(
          recorded.uploads.preview.url,
          recorded.uploads.preview.contentType,
          preview,
        ),
      ]);
      const completed = await this.api.post<{ photo: PhotoSummary }>(
        `api/session/photos/${recorded.photo.photoId}/complete`,
      );
      this.workArea.replaceChildren();
      this.status.replaceChildren();
      this.options.onRecorded(completed.photo);
    } catch (error) {
      this.status.replaceChildren(
        message('fail', error instanceof Error ? error.message : 'Something went wrong.'),
      );
    }
  }
}
