package node_test

// TODO(issue-25): restore remote cancel, uncertain submission and abandon tests on the unified
// 10-state MediaProtocol engine:
//   - TestCancelRejectsUnsupportedAndRunningTasksWithoutRemoteCall
//   - TestCancelStageBoundaries
//   - TestCancelCallerCancellationAndTimeoutKeepWorker
//   - TestExpiredCancelDoesNotInterruptInFlightStatusQuery
//   - TestUncertainSubmitAndBodyTimeoutCases
//   - TestAbandonCancelsInFlightAndSerializesSameNode
