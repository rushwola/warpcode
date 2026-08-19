// 把光标（--line 7 --character 6）放到 main 上试 hover。
// 要先在当前目录有 go.mod（`go mod init demo`）gopls 才会正常工作。
package main

import "fmt"

func main() {
	fmt.Println(greet("Warpcode"))
}

func greet(name string) string {
	return "Hello, " + name + "!"
}
