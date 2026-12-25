import * as faceLandmarksDetection from '@tensorflow-models/face-landmarks-detection'
import '@tensorflow/tfjs-backend-webgl'
import { Device } from '../device'
import { CameraRegion } from './region'

export class Camera extends Device {
	private video: HTMLVideoElement | null = null
	private detector: faceLandmarksDetection.FaceLandmarksDetector | null = null
	private rafId: number | null = null
	private regions: CameraRegion[] = []

	// Raw data for regions to access if needed (though they get it in update)
	public videoWidth = 640
	public videoHeight = 480

	constructor() {
		super('camera', 'Camera')
	}

	public registerRegion(region: CameraRegion) {
		this.regions.push(region)
	}

	async isAvailable(): Promise<boolean> {
		try {
			const devices = await navigator.mediaDevices.enumerateDevices()
			return devices.some(d => d.kind === 'videoinput')
		} catch (e) {
			return false
		}
	}

	async isAccessGranted(): Promise<boolean> {
		// No direct way to check without requesting, but we can assume false if unsure
		// or try to enumerate labels (if labels are present, permission is granted)
		try {
			const devices = await navigator.mediaDevices.enumerateDevices()
			const videoDevices = devices.filter(d => d.kind === 'videoinput')
			return videoDevices.some(d => d.label.length > 0)
		} catch {
			return false
		}
	}

	async requestAccess(): Promise<boolean> {
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ video: true })
			stream.getTracks().forEach(t => t.stop())
			return true
		} catch {
			return false
		}
	}

	async start(): Promise<void> {
		if (this.video) return // Already running

		// 1. Setup Video
		// `stop()` clears `this.video`, so a start that finds a different element
		// there has been stopped and must give up its own stream.
		const video = document.createElement('video')
		const stopped = () => this.video !== video
		this.video = video
		video.style.opacity = '0'
		video.style.pointerEvents = 'none'
		video.style.position = 'fixed'
		video.style.top = '0'
		video.style.left = '0'
		video.style.zIndex = '99999'
		video.width = this.videoWidth
		video.height = this.videoHeight
		video.autoplay = true
		video.playsInline = true
		document.body.appendChild(video)

		try {
			const stream = await navigator.mediaDevices.getUserMedia({
				video: {
					width: this.videoWidth,
					height: this.videoHeight,
					facingMode: 'user'
				}
			})
			if (stopped()) {
				stream.getTracks().forEach(t => t.stop())
				return
			}

			video.srcObject = stream
			await video.play()
			if (stopped()) return

			// 2. Load Model
			if (!this.detector) {
				const model = faceLandmarksDetection.SupportedModels.MediaPipeFaceMesh
				const detectorConfig: any = {
					runtime: 'tfjs',
					refineLandmarks: true, // We need iris for gaze if possible, though user logic used head pose mostly
					maxFaces: 1
				}
				const detector = await faceLandmarksDetection.createDetector(model, detectorConfig)
				if (this.detector) detector.dispose()
				else this.detector = detector
			}
		} catch (e) {
			if (stopped()) return // stopping interrupts play()
			console.error('Camera start failed:', e)
			this.release()
			throw e
		}
		if (stopped()) return

		// 3. Start Loop
		this.loop(video)
		this.dispatchEvent(new Event('start'))
	}

	async stop(): Promise<void> {
		if (this.rafId) {
			cancelAnimationFrame(this.rafId)
			this.rafId = null
		}
		this.release()
		this.dispatchEvent(new Event('stop'))
	}

	/** Turn the camera off. The detector is kept, as reloading it is slow. */
	private release() {
		const stream = this.video?.srcObject as MediaStream | null | undefined
		stream?.getTracks().forEach(t => t.stop())
		this.video?.remove()
		this.video = null
	}

	private loop(video: HTMLVideoElement) {
		const frame = async () => {
			if (this.video !== video) return

			if (this.detector && video.readyState === 4) {
				try {
					const faces = await this.detector.estimateFaces(video)
					const timestamp = Date.now()
					
					if (faces.length > 0) {
						const face = faces[0]
						if (face) {
							// Notify regions
							this.regions.forEach(region => region.update(face, timestamp))
						}
					} else {
						if (timestamp % 2000 < 30) { // Log every ~2 seconds
							console.warn('[Camera] No faces detected')
						}
					}
				} catch (e) {
					console.error('Detection error:', e)
				}
			}

			if (this.video === video) this.rafId = requestAnimationFrame(frame)
		}
		frame()
	}
}
