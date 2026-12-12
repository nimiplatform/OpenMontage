# OpenMontage

Make a 720p video from your own footage, narration or notes. Review the shots, listen to the audio and check subtitle timing before you save the finished MP4.

## Start a production

Launch OpenMontage from Nimi Home and select **新建制作** in Backlot. The studio uses Simplified Chinese. Open **Nimi Center** from the side of the studio to choose models. When a task needs a model, its selection button opens the corresponding setting directly.

- **自备材料快速解说** creates an illustrated explainer. Enter a brief for a proposed script, or paste your own narration with blank lines between scenes. Add an image description to each scene. Approve the plan to generate missing images and speech. Review or redo individual assets before rendering.
- **混合素材制作** combines imported pictures, video and audio with generated media. You can transcribe a source range, revise the text, set source trims and playback speed, and add music. For instrumental music, leave lyrics blank and select a model that supports it.
- **出镜口播** keeps the picture and voice from one MP4 or WebM recording up to 64 MiB. Choose a range of at least one second. Select a speech recognition model that returns word times, then click **转写此范围**. Check the transcript in **剧本**. Confirm the cut and speed to align captions with the original speech. This workflow needs no generated visuals or replacement voice.

Use **字幕** to adjust text, timing, placement and font size. Export SRT or VTT separately, or apply the captions and render again. In **成片**, check the picture and sound and download the MP4. Project export does not post to a social account.

## Work from another device

Keep Nimi Home and OpenMontage running on your PC. Open the [web companion](https://nimi.ai/apps/openmontage) under the same account and allow the media operations you need. The PC processes and renders the media. Desktop, browser and Android registrations have separate project libraries.

After a disconnect, reconnect and select **读取原合成结果** to retrieve the original render. Keep the PC app open until the result is saved. On Android, stay in the app while choosing where to save files.

## Data, costs and limits

Files, drafts and job references are stored in the app workspace on your PC. A cloud model receives the material needed for its task and may incur charges. The studio has no price quote. Check an uncertain submission before starting another job.

The desktop app targets Windows x64 and Apple Silicon Macs. Rendering uses a horizontal 1280 × 720 canvas. A source or preview can be up to 128 MiB. All inputs for a single render must fit in 64 MiB. The other workflow descriptions in the catalogue depend on additional tools. Automated dubbing, avatars, stock retrieval, layered effects and word-by-word highlighting are unavailable here.

OpenMontage for Nimi is adapted from [OpenMontage](https://github.com/OpenMontageInc/OpenMontage) under the AGPL-3.0-only license. [Report a problem](https://github.com/nimiplatform/OpenMontage/issues) with the app version and the step that failed. Keep credentials and private footage out of the report.
