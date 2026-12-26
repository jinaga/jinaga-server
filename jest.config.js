/** @type {import('ts-jest/dist/types').InitialOptionsTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: [
    '**/test/**/*Spec.ts',
  ],
  // `performance` is a read-only property of the global object on current
  // Node, so installing a fake over it throws. Nothing under test reads it;
  // the fake clock is only ever wanted for the date and the timers.
  fakeTimers: {
    doNotFake: ['performance'],
  },
  reporters:
	[
		'./test/reporter.js',
	],
};