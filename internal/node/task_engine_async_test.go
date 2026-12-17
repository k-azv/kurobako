package node_test

// TODO(issue-24/25): restore async media submission, polling, archiving and withdrawal tests on
// the unified 10-state MediaProtocol engine:
//   - TestAsyncTaskFreezesOrderedInputsIntoMetadata
//   - TestAsyncSubmitFirstPacketAndStatusPaths
//   - TestRepeatedRemoteStatusDoesNotNotifyOrAdvanceUpdatedAt
//   - TestAsyncTaskPollsDownloadsAndProducesVersions
//   - TestConfirmedCredentialRotationAppliesToLaterRemoteCalls
//   - TestArchiveFailureRollsBackAndRefreshReusesRemoteTask
//   - TestWithdrawAndLimitsLifecycle
//   - TestArchiveFailureClassificationWithFrozenInput
