#import <AVFoundation/AVFoundation.h>

typedef NS_ENUM(uint8_t, CaptureUpdate) {
    CaptureListening,
    CaptureRecorded,
    CaptureCancelled,
    CaptureError,
};

typedef void (*CaptureCallback)(void *context, uint8_t kind, const uint8_t *bytes, size_t length, const char *error);
static const NSUInteger SampleRate = 24000;
static const NSUInteger RecordingSeconds = 55;

API_AVAILABLE(macos(10.15))
@interface StudioRecording : NSObject
@property (nonatomic, copy) NSString *identifier;
@property (nonatomic) void *context;
@property (nonatomic) CaptureCallback callback;
@property (nonatomic, strong) AVAudioEngine *engine;
@property (nonatomic, strong) NSMutableData *pcm;
@property (nonatomic) BOOL tapped;
- (void)authorize;
- (void)finish:(BOOL)discard error:(const char *)error;
@end

// The main queue owns the session. The tap only converts and appends audio.
static StudioRecording *activeRecording API_AVAILABLE(macos(10.15));

@implementation StudioRecording

- (void)finish:(BOOL)discard error:(const char *)error {
    if (activeRecording != self) return;
    [self.engine stop];
    if (self.tapped) [self.engine.inputNode removeTapOnBus:0];
    NSData *audio = nil;
    if (!discard && !error) {
        @synchronized (self.pcm) { audio = [self.pcm copy]; }
        if (audio.length < SampleRate / 5) error = "DICTATION_NO_SPEECH";
    }
    CaptureUpdate kind = error ? CaptureError : discard ? CaptureCancelled : CaptureRecorded;
    self.callback(self.context, kind, audio.bytes, audio.length, error);
    activeRecording = nil;
}

- (void)record {
    self.engine = [AVAudioEngine new];
    AVAudioInputNode *input = self.engine.inputNode;
    AVAudioFormat *format = [input outputFormatForBus:0];
    if (!input || format.channelCount == 0 || format.sampleRate <= 0) {
        [self finish:NO error:"DICTATION_MIC_UNAVAILABLE"];
        return;
    }

    AVAudioFormat *output = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatInt16
        sampleRate:SampleRate channels:1 interleaved:YES];
    AVAudioConverter *converter = [[AVAudioConverter alloc] initFromFormat:format toFormat:output];
    if (!converter) {
        [self finish:NO error:"DICTATION_MIC_UNAVAILABLE"];
        return;
    }
    self.pcm = [NSMutableData data];
    NSMutableData *pcm = self.pcm;
    AVAudioFrameCount bufferSize = (AVAudioFrameCount)(format.sampleRate / 5);
    AVAudioNodeTapBlock capture = ^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
        (void)when;
        AVAudioFrameCount capacity = (AVAudioFrameCount)ceil(buffer.frameLength * output.sampleRate / format.sampleRate) + 64;
        AVAudioPCMBuffer *converted = [[AVAudioPCMBuffer alloc] initWithPCMFormat:output frameCapacity:capacity];
        if (!converted) return;
        __block BOOL provided = NO;
        AVAudioConverterOutputStatus result = [converter convertToBuffer:converted error:NULL
            withInputFromBlock:^AVAudioBuffer *(AVAudioPacketCount packets, AVAudioConverterInputStatus *status) {
                (void)packets;
                *status = provided ? AVAudioConverterInputStatus_NoDataNow : AVAudioConverterInputStatus_HaveData;
                if (provided) return nil;
                provided = YES;
                return buffer;
            }];
        if (result == AVAudioConverterOutputStatus_Error || !converted.frameLength) return;
        const AudioBuffer data = converted.audioBufferList->mBuffers[0];
        @synchronized (pcm) {
            NSUInteger capacity = SampleRate * RecordingSeconds * sizeof(int16_t);
            NSUInteger remaining = capacity - pcm.length;
            if (remaining > 0) [pcm appendBytes:data.mData length:MIN(remaining, data.mDataByteSize)];
        }
    };
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 270000
    if (@available(macOS 27.0, *)) {
        if (![input installTapOnBus:0 bufferSize:bufferSize format:format error:NULL block:capture]) {
            [self finish:NO error:"DICTATION_MIC_UNAVAILABLE"];
            return;
        }
    } else
#endif
    {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        [input installTapOnBus:0 bufferSize:bufferSize format:format block:capture];
#pragma clang diagnostic pop
    }
    self.tapped = YES;
    [self.engine prepare];
    if (![self.engine startAndReturnError:NULL]) {
        [self finish:NO error:"DICTATION_MIC_UNAVAILABLE"];
        return;
    }
    self.callback(self.context, CaptureListening, NULL, 0, NULL);
    __weak StudioRecording *session = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, RecordingSeconds * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        [session finish:NO error:NULL];
    });
}

- (void)authorize {
    if (![NSBundle.mainBundle objectForInfoDictionaryKey:@"NSMicrophoneUsageDescription"]) {
        [self finish:NO error:"DICTATION_UNAVAILABLE"];
        return;
    }
    __weak StudioRecording *session = self;
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
        dispatch_async(dispatch_get_main_queue(), ^{
            StudioRecording *current = session;
            if (!current || activeRecording != current) return;
            if (granted) {
                [current record];
            } else {
                [current finish:NO error:"DICTATION_MIC_PERMISSION"];
            }
        });
    }];
}
@end

void storybook_dictation_start(const char *identifier, void *context, CaptureCallback callback) {
    NSString *sessionID = [NSString stringWithUTF8String:identifier];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (@available(macOS 10.15, *)) {
            if (activeRecording) {
                callback(context, CaptureError, NULL, 0, "DICTATION_BUSY");
                return;
            }
            StudioRecording *session = [StudioRecording new];
            session.identifier = sessionID;
            session.context = context;
            session.callback = callback;
            activeRecording = session;
            [session authorize];
        } else {
            callback(context, CaptureError, NULL, 0, "DICTATION_UNAVAILABLE");
        }
    });
}

void storybook_dictation_stop(const char *identifier, bool discard) {
    NSString *sessionID = [NSString stringWithUTF8String:identifier];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (@available(macOS 10.15, *)) {
            StudioRecording *session = activeRecording;
            if ([session.identifier isEqualToString:sessionID]) [session finish:discard error:NULL];
        }
    });
}
