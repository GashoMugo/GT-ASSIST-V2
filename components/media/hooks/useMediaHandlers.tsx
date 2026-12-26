import { useCallback } from 'react';

import { fitForUpload, TOO_LARGE } from '../../../utils/fitForUpload';
import { AVAILABLE_EDIT_MODELS, AVAILABLE_IMAGE_MODELS, AVAILABLE_VIDEO_MODELS, ImageAspectRatio, Ltx25AdvancedSettings, MediaItem, MuseTalkLipSyncRequest, EditMode, StylePreset } from '../../../types';

import type { ChutesService } from '../../../services/chutes';

import { isInsufficientCredits } from '../../../services/apiErrors';


export const useMediaHandlers = ({

  chutesService,

  supabaseService,

  userId,

  addToHistory,

  requireSignIn,

  refetchCredits,

  startGeneration,

  updateGenStatus,

  convertUrlToBase64,

  extractFrameFromVideo,

  imagePrompt,

  selectedImageModel,

  imageAspectRatio,

  setGeneratedImageUrl,

  setGeneratedImageItem,

  editPrompt,

  editSourceImage,

  editAspectRatio,

  setEditedImageUrl,

  setEditedImageItem,

  editedImageUrl,

  videoPrompt,

  videoMode,

  sourceImage,

  selectedVideoModel,


  ltx25Settings,

  ltx2VideoUrl,

  ltx2KeyframeStart,

  ltx2KeyframeEnd,

  setGeneratedVideoUrl,

  setGeneratedVideoItem,

  generatedVideoUrl,

  setEditSourceImage,

  setSourceImage,

  setVideoMode,

  setVideoTool,

  setActiveTab,

  setIsCaptureModalOpen,

  setSelectedMediaItem,

  setCapturedFrame,

  setEditPrompt,

  editMode,

  stylePreset,

  editHistory,

  setEditHistory,

  setLipsyncVideoInput,

  setLipsyncVideoPreviewKind,

  setLipsyncVideoPreviewUrl,

  setLipsyncVideoUrl,

}: {

  chutesService: ChutesService;

  supabaseService: import('../../../services/supabase').SupabaseService;

  userId?: string | null;

  addToHistory: (blob: Blob, type: 'image' | 'video', prompt: string) => Promise<MediaItem>;

  requireSignIn: () => boolean;

  refetchCredits: () => void;

  startGeneration: (type: 'image' | 'edit' | 'video') => AbortSignal;

  updateGenStatus: (type: 'image' | 'edit' | 'video', updates: { isGenerating?: boolean; progress?: number; error?: string | null; status?: string | null }) => void;

  convertUrlToBase64: (url: string) => Promise<string>;

  extractFrameFromVideo: (videoUrl: string, timeOffset?: number) => Promise<string>;

  imagePrompt: string;

  selectedImageModel: string;

  imageAspectRatio: ImageAspectRatio;

  setGeneratedImageUrl: (v: string | null) => void;

  setGeneratedImageItem: (v: MediaItem | null) => void;

  editPrompt: string;

  editSourceImage: string | null;

  editAspectRatio: ImageAspectRatio;

  setEditedImageUrl: (v: string | null) => void;

  setEditedImageItem: (v: MediaItem | null) => void;

  editedImageUrl: string | null;

  videoPrompt: string;

  videoMode: 'i2v' | 't2v';

  sourceImage: string | null;

  selectedVideoModel: string;


  ltx25Settings: Ltx25AdvancedSettings;

  ltx2VideoUrl: string;

  ltx2KeyframeStart: string | null;

  ltx2KeyframeEnd: string | null;


  setGeneratedVideoUrl: (v: string | null) => void;

  setGeneratedVideoItem: (v: MediaItem | null) => void;

  generatedVideoUrl: string | null;

  setEditSourceImage: (v: string | null) => void;

  setSourceImage: (v: string | null) => void;

  setVideoMode: (v: 'i2v' | 't2v') => void;

  setVideoTool: (v: 'animate' | 'lipsync') => void;

  setActiveTab: (v: 'image' | 'edit' | 'video' | 'gallery') => void;

  setIsCaptureModalOpen: (v: boolean) => void;

  setSelectedMediaItem: (v: MediaItem | null) => void;

  setCapturedFrame: (v: string | null) => void;

  setEditPrompt: (v: string) => void;

  setLipsyncVideoInput: (v: string) => void;

  setLipsyncVideoPreviewKind: (v: 'video' | null) => void;

  setLipsyncVideoPreviewUrl: (v: string | null) => void;

  setLipsyncVideoUrl: (v: string) => void;

    editMode: 'smart' | 'remove_bg' | 'upscale' | 'style_transfer';

    stylePreset: string;

    editHistory: string[];

    setEditHistory: (v: string[] | ((prev: string[]) => string[])) => void;

}) => {

  /** Shows why a generation failed. The server has already refunded it. */
  const reportFailure = useCallback((type: 'image' | 'edit' | 'video', err: unknown, fallback: string) => {

    if (err instanceof Error && err.name === 'AbortError') return;

    updateGenStatus(type, { error: (err instanceof Error && err.message) || fallback });

    if (isInsufficientCredits(err)) alert('Insufficient credits. Please add more credits to continue.');

  }, [updateGenStatus]);



  const handleImageGeneration = useCallback(async () => {

    if (!imagePrompt) return;



    if (!requireSignIn()) return;



    const signal = startGeneration('image');

    setGeneratedImageUrl(null);

    setGeneratedImageItem(null);



    try {

      const model = AVAILABLE_IMAGE_MODELS.find(m => m.id === selectedImageModel);

      const rawBlob = await chutesService.generateImage({

        prompt: imagePrompt,

        modelUrl: model?.url || '',

        modelId: selectedImageModel,

        aspectRatio: imageAspectRatio

      }, signal);



      const item = await addToHistory(rawBlob, 'image', imagePrompt);

      setGeneratedImageUrl(item.url);

      setGeneratedImageItem(item);

    } catch (err: unknown) {

      reportFailure('image', err, 'Image generation failed');

    } finally {

      refetchCredits();

      if (!signal.aborted) updateGenStatus('image', { isGenerating: false, progress: 100 });

    }

  }, [

    addToHistory,

    chutesService,

    requireSignIn, reportFailure, refetchCredits,

    imageAspectRatio,

    imagePrompt,

    selectedImageModel,

    setGeneratedImageItem,

    setGeneratedImageUrl,

    startGeneration,

    updateGenStatus,

  ]);



  const handleEditGeneration = useCallback(async () => {

    if (!editPrompt || !editSourceImage) return;



    if (!requireSignIn()) return;



    const signal = startGeneration('edit');

    setEditedImageUrl(null);

    setEditedImageItem(null);



    try {

      const modelUrl = AVAILABLE_EDIT_MODELS[0].url;

      const rawBlob = await chutesService.editImage({

        prompt: editPrompt,

        image_b64: editSourceImage,

        modelUrl,

        aspectRatio: editAspectRatio

      }, signal);



      const item = await addToHistory(rawBlob, 'image', editPrompt + " (Edited)");

      setEditedImageUrl(item.url);

      setEditedImageItem(item);

    } catch (err: unknown) {

      reportFailure('edit', err, 'Edit failed');

    } finally {

      refetchCredits();

      if (!signal.aborted) updateGenStatus('edit', { isGenerating: false, progress: 100 });

    }

  }, [

    addToHistory,

    chutesService,

    requireSignIn, reportFailure, refetchCredits,

    editAspectRatio,

    editPrompt,

    editSourceImage,

    setEditedImageItem,

    setEditedImageUrl,

    startGeneration,

    updateGenStatus,

  ]);



  const handleVideoGeneration = useCallback(async () => {

    if (!videoPrompt) return;

    if (videoMode === 'i2v' && !sourceImage) return;



    if (!requireSignIn()) return;



    const signal = startGeneration('video');

    setGeneratedVideoUrl(null);

    setGeneratedVideoItem(null);



    try {

      const model = AVAILABLE_VIDEO_MODELS.find(m => m.id === selectedVideoModel);

      if (!model) throw new Error("Selected video model not found");

      const modelUrl = model.url;



      const blob = await chutesService.generateVideo({

        prompt: videoPrompt,

        image: videoMode === 'i2v' ? sourceImage! : undefined,

        modelUrl,

        modelId: selectedVideoModel,

        ltx25Params: model.id.includes('ltx-25') ? {

          settings: ltx25Settings,

          videoUrl: ltx2VideoUrl,

          keyframeStart: ltx2KeyframeStart,

          keyframeEnd: ltx2KeyframeEnd

        } : undefined

      }, signal, (retryNumber, maxRetries) => {

        updateGenStatus('video', { status: `Chutes at capacity — retrying (${retryNumber}/${maxRetries})…` });

      });



      const item = await addToHistory(blob, 'video', videoPrompt);

      setGeneratedVideoUrl(item.url);

      setGeneratedVideoItem(item);

    } catch (err: unknown) {

      reportFailure('video', err, 'Video generation failed');

    } finally {

      refetchCredits();

      updateGenStatus('video', { status: null });

      if (!signal.aborted) updateGenStatus('video', { isGenerating: false, progress: 100 });

    }

  }, [

    addToHistory,

    chutesService,

    requireSignIn, reportFailure, refetchCredits,

    ltx2KeyframeEnd,

    ltx2KeyframeStart,


    ltx25Settings,

    ltx2VideoUrl,

    selectedVideoModel,

    setGeneratedVideoItem,

    setGeneratedVideoUrl,

    sourceImage,

    startGeneration,

    updateGenStatus,

    videoMode,

    videoPrompt,

  ]);



  const handleLipSyncGeneration = useCallback(async (request: MuseTalkLipSyncRequest) => {

    if (!request.video_input?.trim() || !request.audio_input?.trim()) return;



    if (!requireSignIn()) return;



    const signal = startGeneration('video');

    setGeneratedVideoUrl(null);

    setGeneratedVideoItem(null);



    try {

      const blob = await chutesService.generateLipSync(request, signal);



      const descParts = [

        `fps=${request.fps ?? 25}`,

        `batch=${request.batch_size ?? 8}`,

        `mode=${request.parsing_mode ?? 'jaw'}`

      ];



      const item = await addToHistory(blob, 'video', `Lip Sync (${descParts.join(', ')})`);

      setGeneratedVideoUrl(item.url);

      setGeneratedVideoItem(item);

    } catch (err: unknown) {

      reportFailure('video', err, 'Lip sync failed');

    } finally {

      refetchCredits();

      if (!signal.aborted) updateGenStatus('video', { isGenerating: false, progress: 100 });

    }

  }, [

    addToHistory,

    chutesService,

    requireSignIn, reportFailure, refetchCredits,

    setGeneratedVideoItem,

    setGeneratedVideoUrl,

    startGeneration,

    updateGenStatus,

  ]);



  const setLipSyncVideoPreview = useCallback((kind: 'video' | null, url: string | null) => {

    setLipsyncVideoPreviewKind(kind);

    setLipsyncVideoPreviewUrl(url);

  }, [setLipsyncVideoPreviewKind, setLipsyncVideoPreviewUrl]);



  const transferToEdit = useCallback(async (imageUrl: string | null, isBase64: boolean = false) => {

    if (!imageUrl) return;

    try {

      const b64 = await fitForUpload(isBase64 ? imageUrl : await convertUrlToBase64(imageUrl));

      setEditSourceImage(b64);

      setActiveTab('edit');

      updateGenStatus('edit', { error: null });

      setIsCaptureModalOpen(false);

      setSelectedMediaItem(null);

    } catch (e) {


      updateGenStatus('edit', { error: (e instanceof Error && e.message === TOO_LARGE ? TOO_LARGE : 'Failed to load image for editing.') });

    }

  }, [

    convertUrlToBase64,

    setActiveTab,

    setEditSourceImage,

    setIsCaptureModalOpen,

    setSelectedMediaItem,

    updateGenStatus,

  ]);



  const transferToVideo = useCallback(async (imageUrl: string | null, isBase64: boolean = false) => {

    if (!imageUrl) return;

    try {

      const b64 = await fitForUpload(isBase64 ? imageUrl : await convertUrlToBase64(imageUrl));

      setSourceImage(b64);

      setVideoMode('i2v');

      setVideoTool('animate');

      setActiveTab('video');

      updateGenStatus('video', { error: null });

      setIsCaptureModalOpen(false);

      setSelectedMediaItem(null);

    } catch (e) {


      updateGenStatus('video', { error: (e instanceof Error && e.message === TOO_LARGE ? TOO_LARGE : 'Failed to load image for animation.') });

    }

  }, [

    convertUrlToBase64,

    setActiveTab,

    setIsCaptureModalOpen,

    setSelectedMediaItem,

    setSourceImage,

    setVideoMode,

    setVideoTool,

    updateGenStatus,

  ]);



  const transferToLipSyncFromVideo = useCallback(async (videoUrl: string) => {

    try {

      const input = /^https?:\/\//i.test(videoUrl) ? videoUrl : await convertUrlToBase64(videoUrl);

      setVideoTool('lipsync');

      setActiveTab('video');

      setLipsyncVideoInput(input);

      setLipSyncVideoPreview('video', input);

      setLipsyncVideoUrl('');

      updateGenStatus('video', { error: null });

    } catch (e) {

      void e;

      updateGenStatus('video', { error: "Failed to load video for lip sync." });

    }

  }, [

    convertUrlToBase64,

    setActiveTab,

    setLipSyncVideoPreview,

    setLipsyncVideoInput,

    setLipsyncVideoUrl,

    setVideoTool,

    updateGenStatus,

  ]);



  const handleUsePreviewVideoForLipSync = useCallback(async () => {

    if (!generatedVideoUrl) return;

    try {

      await transferToLipSyncFromVideo(generatedVideoUrl);

    } catch (e) {

      void e;

      updateGenStatus('video', { error: "Failed to load preview video for lip sync." });

    }

  }, [generatedVideoUrl, transferToLipSyncFromVideo, updateGenStatus]);



  const handleExtendVideo = useCallback(async () => {

    if (!generatedVideoUrl) return;

    updateGenStatus('video', { error: null });



    try {

      const lastFrame = await extractFrameFromVideo(generatedVideoUrl);

      setCapturedFrame(lastFrame);

      setIsCaptureModalOpen(true);

    } catch (e) {

      void e;

      updateGenStatus('video', { error: "Could not extract last frame from video." });

    }

  }, [

    extractFrameFromVideo,

    generatedVideoUrl,

    setCapturedFrame,

    setIsCaptureModalOpen,

    updateGenStatus,

  ]);



  const applyQuickEdit = useCallback((prompt: string) => {

    setEditPrompt(prompt);

  }, [setEditPrompt]);



  // NEW: handleAdvancedEdit — calls editImageAdvanced with editMode

  const handleAdvancedEdit = useCallback(async (editMode: string, stylePreset?: string) => {

    if (!editSourceImage) return;



    if (!requireSignIn()) return;



    const signal = startGeneration('edit');

    setEditedImageUrl(null);

    setEditedImageItem(null);



    try {

      const modelUrl = AVAILABLE_EDIT_MODELS[0].url;

      const rawBlob = await chutesService.editImageAdvanced({

        prompt: editPrompt,

        image_b64: editSourceImage,

        modelUrl,

        aspectRatio: editAspectRatio,

        editMode: editMode as EditMode,

        stylePreset: stylePreset as StylePreset,

      }, signal);



      const item = await addToHistory(rawBlob, 'image', editPrompt + ` (${editMode})`);

      setEditedImageUrl(item.url);

      setEditedImageItem(item);

    } catch (err: unknown) {

      reportFailure('edit', err, 'Edit failed');

    } finally {

      refetchCredits();

      if (!signal.aborted) updateGenStatus('edit', { isGenerating: false, progress: 100 });

    }

  }, [

    addToHistory, chutesService, requireSignIn, reportFailure, refetchCredits, editAspectRatio, editPrompt,

    editSourceImage, setEditedImageItem, setEditedImageUrl,

    startGeneration, updateGenStatus,

  ]);



  // NEW: handleEditAgain — push current result to editHistory, set as new source

  const handleEditAgain = useCallback(async () => {

    if (!editedImageUrl) return;

    let next: string;
    try {
      // The result is a blob: address that only this tab can read; the request needs the picture itself.
      next = await fitForUpload(await convertUrlToBase64(editedImageUrl));
    } catch {
      updateGenStatus('edit', { error: 'Failed to load image for editing.' });
      return;
    }

    setEditHistory((prev: string[]) => [...prev, editSourceImage || '']);

    setEditSourceImage(next);

    setEditedImageUrl(null);

    setEditedImageItem(null);

    updateGenStatus('edit', { error: null });

    setActiveTab('edit');

  }, [

    editedImageUrl, editSourceImage, setEditHistory,

    setEditSourceImage, setEditedImageUrl, setEditedImageItem,

    updateGenStatus, setActiveTab, convertUrlToBase64,

  ]);



  // NEW: handleUndo — pop last source from editHistory

  const handleUndo = useCallback(() => {

    if (editHistory.length === 0) return;

    const previousSource = editHistory[editHistory.length - 1];

    setEditHistory((prev: string[]) => prev.slice(0, -1));

    setEditSourceImage(previousSource);

    setEditedImageUrl(null);

    setEditedImageItem(null);

  }, [

    editHistory, setEditHistory, setEditSourceImage,

    setEditedImageUrl, setEditedImageItem,

  ]);



  return {

    handleImageGeneration,

    handleEditGeneration,

    handleVideoGeneration,

    handleLipSyncGeneration,

    setLipSyncVideoPreview,

    transferToEdit,

    transferToVideo,

    transferToLipSyncFromVideo,

    handleUsePreviewVideoForLipSync,

    handleExtendVideo,

    applyQuickEdit,

    handleAdvancedEdit,

    handleEditAgain,

    handleUndo,

  };

};


